import { createDockerClient, createSingleFileTar } from '../docker/client.js'
import { getCachedInstallationToken, getGithubConfig } from '../github/auth.js'
import { config } from '../config.js'
import {
  buildAgentSecretsPayload,
  loadExtraOpenCodeConfigContent,
  resolveProviderCredentials,
} from '../credentials.js'
import { withRetry, sleep } from '../queue/utils.js'
import { RetainedLines, TailText } from './bounded.js'
import type { Task } from '../db/index.js'
import type { Executor, ExecutionResult } from './executor.js'

type DataNotifier = {
  promise: Promise<void>
  resolve: () => void
}

function makeNotifier(): DataNotifier {
  let resolve!: () => void
  const promise = new Promise<void>((r) => {
    resolve = r
  })
  return { promise, resolve }
}

type DockerExecution = {
  containerId: string
  aborted: boolean
  lines: RetainedLines
  stdout: TailText
  done: boolean
  exitCode: number | null
  notifier: DataNotifier
}

export class DockerExecutor implements Executor {
  private executions = new Map<string, DockerExecution>()

  private getOrCreate(executionId: string): DockerExecution {
    const existing = this.executions.get(executionId)
    if (existing) return existing

    // On-demand registration — used by reconcile to re-attach to existing containers.
    // For DockerExecutor, executionId is the Docker container ID.
    const exec: DockerExecution = {
      containerId: executionId,
      aborted: false,
      lines: new RetainedLines(),
      stdout: new TailText(),
      done: false,
      exitCode: null,
      notifier: makeNotifier(),
    }
    this.executions.set(executionId, exec)
    this.drive(exec).catch((err: unknown) => {
      console.error(`[docker-executor] driver error for ${executionId}:`, err)
      if (!exec.done) {
        exec.done = true
        exec.exitCode = -1
        this.notify(exec)
      }
    })
    return exec
  }

  private notify(exec: DockerExecution): void {
    const old = exec.notifier
    exec.notifier = makeNotifier()
    old.resolve()
  }

  private async drive(exec: DockerExecution): Promise<void> {
    const docker = createDockerClient()
    let lastLogFetch = 0

    while (!exec.aborted) {
      const info = await withRetry(() => docker.inspectContainer(exec.containerId))

      if (info.State.Status !== 'running') {
        const finalLogs = await withRetry(() =>
          docker.getContainerLogs(exec.containerId, lastLogFetch),
        )
        try {
          await docker.removeContainer(exec.containerId)
        } catch {
          // best-effort
        }

        const newLines = finalLogs.split('\n').filter((l) => l.trim().length > 0)
        for (const line of newLines) exec.lines.push(line)
        exec.stdout.push(finalLogs)
        exec.exitCode = info.State.ExitCode
        exec.done = true
        this.notify(exec)
        return
      }

      const fetchAt = Math.floor(Date.now() / 1000)
      if (fetchAt > lastLogFetch) {
        const logs = await withRetry(() =>
          docker.getContainerLogs(exec.containerId, lastLogFetch, fetchAt),
        )
        if (logs.trim().length > 0) {
          const newLines = logs.split('\n').filter((l) => l.trim().length > 0)
          for (const line of newLines) exec.lines.push(line)
          exec.stdout.push(logs)
          this.notify(exec)
        }
        // Docker `since` is inclusive and `until` is exclusive, so bounding
        // intermediate polls by `until=fetchAt` and advancing `lastLogFetch` to
        // `fetchAt` prevents dropping lines emitted later in that same second.
        lastLogFetch = fetchAt
      }

      await sleep(2000)
    }
  }

  async run(task: Task): Promise<{ executionId: string }> {
    // Validate least-privilege provider credentials before creating the container.
    const creds = resolveProviderCredentials(task.modelId)
    const extraConfigContent = loadExtraOpenCodeConfigContent()

    const githubConfig = getGithubConfig()
    const token = await getCachedInstallationToken(githubConfig)
    const isCiFix = task.ciFixAttempts > 0

    const docker = createDockerClient()
    const container = await docker.createContainer({
      image: config.agentImage,
      env: {
        TASK_ID: task.id,
        TASK_DESCRIPTION: task.description,
        REPO: task.repo,
        BASE_BRANCH: task.baseBranch,
        NEW_BRANCH: task.branch!,
        // Canonical OpenCode provider/model[#variant] identifier.
        KALOS_MODEL_ID: creds.modelId,
        ...(extraConfigContent ? { KALOS_OPENCODE_CONFIG_CONTENT: extraConfigContent } : {}),
        // Shared mise cache mounted read-only; runtime.ts falls back to a
        // per-task ephemeral dir if a project needs an unseeded toolchain.
        MISE_DATA_DIR: '/cache/mise',
        ...(isCiFix ? { CHECKOUT_EXISTING_BRANCH: '1', FORCE_PUSH: '1' } : {}),
      },
      // Named volume mounted read-only so a task cannot poison shared shims
      // for subsequent tasks. Docker still copies image-seeded contents into
      // an empty named volume on first mount.
      binds: [`${config.toolchainVolume}:/cache/mise:ro`],
      memoryBytes: config.agentMemoryMb * 1024 * 1024,
      capDrop: ['ALL'],
    })

    // Inject least-privilege provider-scoped secrets via an ephemeral 0600 file
    // inside /run/secrets instead of container Env (which stays visible in
    // `docker inspect` and /proc/1/environ). The agent reads and unlinks
    // /run/secrets/agent.json immediately at startup.
    try {
      const secretsPayload = Buffer.from(
        JSON.stringify(buildAgentSecretsPayload(token, creds)),
        'utf8',
      )
      const secretsTar = createSingleFileTar('agent.json', secretsPayload, {
        mode: 0o600,
        uid: 1000,
        gid: 1000,
        uname: 'node',
        gname: 'node',
      })
      await docker.putContainerArchive(container.id, '/run/secrets', secretsTar)
      await docker.startContainer(container.id)
    } catch (err) {
      try {
        await docker.removeContainer(container.id)
      } catch {
        // best-effort cleanup so secrets do not linger in an unstarted container
      }
      throw err
    }

    const exec: DockerExecution = {
      containerId: container.id,
      aborted: false,
      lines: new RetainedLines(),
      stdout: new TailText(),
      done: false,
      exitCode: null,
      notifier: makeNotifier(),
    }
    this.executions.set(container.id, exec)

    this.drive(exec).catch((err: unknown) => {
      console.error(`[docker-executor] driver error for ${container.id}:`, err)
      if (!exec.done) {
        exec.done = true
        exec.exitCode = -1
        this.notify(exec)
      }
    })

    return { executionId: container.id }
  }

  async *logs(executionId: string): AsyncIterable<string> {
    const exec = this.getOrCreate(executionId)
    let consumed = 0

    while (true) {
      if (consumed < exec.lines.earliestIndex) consumed = exec.lines.earliestIndex
      while (consumed < exec.lines.length) {
        const line = exec.lines.at(consumed)
        consumed++
        if (line !== undefined) yield line
      }
      if (exec.done) return
      await exec.notifier.promise
    }
  }

  async wait(executionId: string): Promise<ExecutionResult> {
    const exec = this.getOrCreate(executionId)

    while (!exec.done) {
      await exec.notifier.promise
    }

    return { exitCode: exec.exitCode ?? -1, stdout: exec.stdout.toString(), stderr: '' }
  }

  async cleanup(executionId: string): Promise<void> {
    const exec = this.executions.get(executionId)
    if (!exec) return

    exec.aborted = true
    // Signal waiters immediately so logs() and wait() can return.
    if (!exec.done) {
      exec.done = true
      exec.exitCode = -1
      this.notify(exec)
    }

    const docker = createDockerClient()
    try {
      await docker.stopContainer(exec.containerId)
    } catch {
      // best-effort
    }
    try {
      await docker.removeContainer(exec.containerId)
    } catch {
      // best-effort
    }

    this.executions.delete(executionId)
  }
}
