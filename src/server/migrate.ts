import { openDatabase } from './database'

openDatabase().close()
console.log('Reader database is up to date.')
