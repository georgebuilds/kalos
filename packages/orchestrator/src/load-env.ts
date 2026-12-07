import { loadDotEnv } from './startup.js'

// Side-effect bootstrap shim imported first by index.ts so repo-root .env is
// loaded before config.ts and db/index.ts evaluate.
loadDotEnv()
