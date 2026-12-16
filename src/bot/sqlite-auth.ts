// DB-backed WhatsApp auth state (Levanter-style): creds + all Signal keys in
// ONE SQLite file (data/auth.db) instead of ~800 loose files in data/session/
// plus a separately-encrypted creds.json.enc.
//
// Why: loose files can skew — creds fresh while keys go stale, a truncated
// write drops one session, a partial restore leaves the bot "connected" but
// deaf. A single SQLite store is atomic: the whole session is one transaction,
// so it can never be half-restored. The on-disk format mirrors
// useMultiFileAuthState exactly (same Buffer JSON encoding, same key ids in
// fixFileName form), so a migration is lossless and the behaviour is identical.
import { chmodSync, existsSync } from 'node:fs'
import { mkdir, readdir, readFile, rename } from 'node:fs/promises'
import { join } from 'node:path'
import {
    initAuthCreds,
    proto,
    type AuthenticationState,
    type SignalDataSet,
    type SignalKeyStore,
} from 'baileys'
import { config } from '../config.ts'
import { openDatabase, type SqliteHandle } from '../db/sqlite.js'
import { createLogger } from '../logger.js'
import { bufferReplacer, bufferReviver, decryptSession, encryptSession } from './vault.js'

const log = createLogger(config.logLevel, { scope: 'auth-db' })

// Same filename mangling useMultiFileAuthState applies: '/' -> '__', ':' -> '-'.
// Key ids are stored in this fixed form so a lookup is byte-identical to the
// file store (a file named `session-<fixedId>.json` and a DB row
// ('session', <fixedId>) are the same key).
const fixFileName = (file: string): string => file?.replace(/\//g, '__')?.replace(/:/g, '-')

const KEY_TYPES = [
    'pre-key',
    'session',
    'sender-key',
    'sender-key-memory',
    'app-state-sync-key',
    'app-state-sync-version',
    'lid-mapping',
    'device-list',
    'tctoken',
    'identity-key',
] as const

const KEY_FILE_RE = new RegExp(
    `^(${KEY_TYPES.join('|')})-(.+)\.json$`,
)

function openAuthDb(dbPath: string): SqliteHandle {
    const db = openDatabase(dbPath)
    db.exec(`
        CREATE TABLE IF NOT EXISTS auth_creds (
            id INTEGER PRIMARY KEY CHECK (id = 1),
            data TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS auth_keys (
            type TEXT NOT NULL,
            id TEXT NOT NULL,
            value TEXT NOT NULL,
            PRIMARY KEY (type, id)
        );
    `)
    try {
        db.pragma('journal_mode = WAL')
    } catch {
        // WAL is best-effort; the tables above are what matter.
    }
    try {
        chmodSync(dbPath, 0o600)
    } catch {
        // Permissions are best-effort.
    }
    return db
}

function readCredsRow(db: SqliteHandle): AuthenticationState['creds'] | null {
    const row = db.prepare('SELECT data FROM auth_creds WHERE id = 1').get() as
        | { data: string }
        | undefined
    if (!row) return null
    try {
        return JSON.parse(decryptSession(row.data), bufferReviver) as AuthenticationState['creds']
    } catch (error) {
        throw new Error(`Stored WhatsApp session in ${config.authDbPath} cannot be decrypted: ${(error as Error).message}`)
    }
}

function writeCredsRow(db: SqliteHandle, creds: AuthenticationState['creds']): void {
    const data = encryptSession(JSON.stringify(creds, bufferReplacer))
    db.prepare('INSERT INTO auth_creds (id, data) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data').run(data)
}

function readKeyRow(
    db: SqliteHandle,
    type: string,
    fixedId: string,
): unknown {
    const row = db.prepare('SELECT value FROM auth_keys WHERE type = ? AND id = ?').get(type, fixedId) as
        | { value: string }
        | undefined
    if (!row) return undefined
    return JSON.parse(row.value, bufferReviver)
}

export interface SQLiteAuthState {
    state: AuthenticationState
    saveCreds: () => Promise<void>
}

export async function useSQLiteAuthState(dbPath: string): Promise<SQLiteAuthState> {
    await mkdir(join(dbPath, '..'), { recursive: true }).catch(() => undefined)
    const db = openAuthDb(dbPath)

    let creds = readCredsRow(db)
    if (!creds) {
        creds = initAuthCreds()
        writeCredsRow(db, creds)
    }

    // Capture the live creds object: Baileys mutates state.creds in place, so
    // saveCreds must serialise whatever it holds at call time, not a snapshot.
    const liveCreds = creds

    const keys: SignalKeyStore = {
        get: async (type, ids) => {
            const data: { [id: string]: unknown } = {}
            for (const id of ids) {
                const value = readKeyRow(db, type, fixFileName(id))
                if (value === undefined || value === null) continue
                data[id] =
                    type === 'app-state-sync-key'
                        ? proto.Message.AppStateSyncKeyData.fromObject(value as Record<string, unknown>)
                        : value
            }
            return data as never
        },
        set: async (data: SignalDataSet) => {
            const rows: { type: string; id: string; value: string | null }[] = []
            for (const category of Object.keys(data) as (keyof SignalDataSet)[]) {
                const entries = data[category]
                if (!entries) continue
                for (const id of Object.keys(entries)) {
                    const value = (entries as Record<string, unknown>)[id]
                    rows.push({
                        type: category as string,
                        id: fixFileName(id),
                        value: value === null || value === undefined ? null : JSON.stringify(value, bufferReplacer),
                    })
                }
            }
            const apply = db.transaction(() => {
                const upsert = db.prepare('INSERT INTO auth_keys (type, id, value) VALUES (?, ?, ?) ON CONFLICT(type, id) DO UPDATE SET value = excluded.value')
                const remove = db.prepare('DELETE FROM auth_keys WHERE type = ? AND id = ?')
                for (const row of rows) {
                    if (row.value === null) remove.run(row.type, row.id)
                    else upsert.run(row.type, row.id, row.value)
                }
            })
            apply()
        },
        clear: async () => {
            db.exec('DELETE FROM auth_keys')
        },
    }

    return {
        state: { creds: liveCreds, keys },
        saveCreds: async () => {
            writeCredsRow(db, liveCreds)
        },
    }
}

// True when the DB holds a registered (linked) session. Does not create the
// DB file just by checking.
export function hasDbSession(dbPath: string): boolean {
    if (!existsSync(dbPath)) return false
    let db: SqliteHandle | null = null
    try {
        db = openAuthDb(dbPath)
        return readCredsRow(db)?.registered === true
    } catch {
        return false
    } finally {
        db?.close()
    }
}

export interface MigrationResult {
    keys: number
    creds: boolean
    archivedTo: string | null
}

// One-time import of a file-based session (data/session/) into the DB.
// Returns { keys, creds, archivedTo }. If the DB already holds a registered
// session, returns { keys: -1, ... } and does nothing (the DB is authoritative).
// On any failure the transaction rolls back and the session dir is left alone,
// so the caller can fall back to the file store.
export async function migrateSessionDirToDb(sessionDir: string, dbPath: string): Promise<MigrationResult> {
    if (!existsSync(sessionDir)) return { keys: 0, creds: false, archivedTo: null }
    if (hasDbSession(dbPath)) return { keys: -1, creds: true, archivedTo: null }

    // Creds: prefer the vault-sealed file, fall back to plain creds.json.
    let creds: AuthenticationState['creds'] | null = null
    const sealed = join(sessionDir, 'creds.json.enc')
    const plain = join(sessionDir, 'creds.json')
    if (existsSync(sealed)) {
        creds = JSON.parse(decryptSession(await readFile(sealed, 'utf8')), bufferReviver) as AuthenticationState['creds']
    } else if (existsSync(plain)) {
        creds = JSON.parse(await readFile(plain, 'utf8'), bufferReviver) as AuthenticationState['creds']
    }

    const entries = await readdir(sessionDir)
    const keyRows: { type: string; id: string; value: string }[] = []
    for (const name of entries) {
        const match = KEY_FILE_RE.exec(name)
        if (!match) continue
        const type = match[1] as string
        const fixedId = match[2] as string
        if (!type || !fixedId) continue
        try {
            const parsed = JSON.parse(await readFile(join(sessionDir, name), 'utf8'), bufferReviver)
            keyRows.push({ type, id: fixedId, value: JSON.stringify(parsed, bufferReplacer) })
        } catch (error) {
            log.warn('Skipping unreadable session key %s: %s', name, (error as Error).message)
        }
    }

    if (!creds && keyRows.length === 0) return { keys: 0, creds: false, archivedTo: null }

    const db = openAuthDb(dbPath)
    try {
        const apply = db.transaction(() => {
            if (creds) writeCredsRow(db, creds)
            const upsert = db.prepare(
                'INSERT INTO auth_keys (type, id, value) VALUES (?, ?, ?) ON CONFLICT(type, id) DO UPDATE SET value = excluded.value',
            )
            for (const row of keyRows) upsert.run(row.type, row.id, row.value)
        })
        apply()
    } finally {
        db.close()
    }

    // Only archive the files AFTER the DB commit, so a failed import never
    // destroys the only copy of the session.
    const archivedTo = `${sessionDir}.migrated-${new Date().toISOString().replace(/[:.]/g, '-')}`
    try {
        await rename(sessionDir, archivedTo)
        log.info('File session archived at %s', archivedTo)
    } catch (error) {
        log.warn('Could not archive the file session (DB is authoritative): %s', (error as Error).message)
        return { keys: keyRows.length, creds: Boolean(creds), archivedTo: null }
    }
    return { keys: keyRows.length, creds: Boolean(creds), archivedTo }
}
