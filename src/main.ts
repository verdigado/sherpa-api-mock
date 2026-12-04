import { createServer } from 'node:http'
import { createApp } from './app.ts'
import { config } from './config.ts'
import { openDatabase } from './store/db.ts'
import { seedIfEmpty } from './store/seed.ts'

const db = seedIfEmpty(openDatabase(config.databasePath))

createServer(createApp(db)).listen(
  { host: config.host, port: config.port },
  () => {
    console.info(
      `server running on ${config.host ?? 'all interfaces'}, port ${config.port}, database at ${config.databasePath}`
    )
  }
)
