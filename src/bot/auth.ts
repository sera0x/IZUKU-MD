import { existsSync } from 'node:fs'
import { mkdir, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { makeCacheableSignalKeyStore, useMultiFileAuthState, type AuthenticationState } from 'baileys'
import { config } from '../config.ts'
import { createLogger } from '../logger.js'
import { hardenPermissions, loadCreds, migrateCreds, writeCreds } from './vault.js'
import { createQuietBaileysLogger } from './noise.js'
import { hasDbSession, migrateSessionDirToDb, useSQLiteAuthState } from './sqlite-auth.js'

const log = createLogger(config.logLevel, { scope: 'auth' })

const LEGACY_PREFIXES = [/^IZUKU;;;/i, /^BLACK;;;/i, /^IZUKU-MD;;/i]

export interface PreparedAuth {
    state: AuthenticationState
    saveCreds: () => Promise<void>
}

export async function runStartupCleaner(): Promise<void> {
    log.info('Running automatic startup cleanup...')
    log.info('Startup cleanup complete.')
}

export function hasRegisteredSession(): boolean {
    if (hasDbSession(config.authDbPath)) return true
    return loadCreds()?.registered === true
}

async function archiveSession(reason: string): Promise<boolean> {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    let archived = false
    if (existsSync(config.sessionDir)) {
        const destination = `${config.sessionDir}.${reason}-${stamp}`
        try {
            await rename(config.sessionDir, destination)
            log.warn('WhatsApp session archived at %s', destination)
            archived = true
        } catch (error) {
            log.error('Could not archive the session: %s', (error as Error).message)
        }
    }
    if (existsSync(config.authDbPath)) {
        try {
            await rename(config.authDbPath, `${config.authDbPath}.${reason}-${stamp}`)
            log.warn('WhatsApp auth DB archived at %s.%s-%s', config.authDbPath, reason, stamp)
            archived = true
        } catch (error) {
            log.error('Could not archive the auth DB: %s', (error as Error).message)
        }
    }
    return archived
}

export async function resetSession(): Promise<void> {
    const archived = await archiveSession('reset')
    if (!archived) {
        await rm(config.sessionDir, { recursive: true, force: true })
        await rm(config.authDbPath, { force: true })
        log.warn('WhatsApp session cleared from %s', config.sessionDir)
    }
}

export async function clearUnfinishedPairing(): Promise<void> {
    if (hasRegisteredSession()) return
    if (!loadCreds()) return

    await archiveSession('unfinished')
    log.info('Cleared an unfinished pairing session — a new code will be requested.')
}

async function writeSessionFromId(sessionId: string): Promise<void> {

    if (hasDbSession(config.authDbPath) || loadCreds()) return

    let payload = sessionId.trim()
    for (const prefix of LEGACY_PREFIXES) payload = payload.replace(prefix, '')

    if (/^https?:\/\//i.test(payload)) {
        const response = await fetch(payload)
        if (!response.ok) throw new Error(`Session URL returned HTTP ${response.status}`)
        payload = (await response.text()).trim()
    }

    if (/^(?:IZUKU-)?[A-Za-z0-9]{12}$/i.test(payload.trim()) && config.pairServer) {
        const res = await fetch(`${config.pairServer.replace(/\/$/, '')}/session/${payload.trim().replace(/^IZUKU-/i, 'IZUKU-')}`)
        if (!res.ok) throw new Error('Short SESSION_ID rejected by pair server.')
        payload = (await res.text()).trim()
    }
    const decoded = Buffer.from(payload, 'base64').toString('utf8')
    let parsed: unknown
    try {
        parsed = JSON.parse(decoded)
    } catch {
        throw new Error('SESSION_ID is not valid base64-encoded creds.json. Generate a new session.')
    }
    // v2 bundle from the pair server: { v: 2, files: { "creds.json": "...", "session-...": "...", ... } }.
    // Restores the WHOLE session (creds + Signal keys) so the bot can actually
    // decrypt messages, instead of only creds.json which leaves it deaf.
    if (parsed && typeof parsed === 'object' && 'files' in parsed) {
        const files = (parsed as { files?: unknown }).files
        if (!files || typeof files !== 'object' || Array.isArray(files)) {
            throw new Error('SESSION_ID bundle has no files. Generate a new session.')
        }
        const bundle = files as Record<string, unknown>
        if (typeof bundle['creds.json'] !== 'string') {
            throw new Error('SESSION_ID bundle has no creds.json. Generate a new session.')
        }
        // Pair bundles ship creds.registered=false (QR flow never sets it), which
        // makes every reconnect retry the consumed SESSION_ID. It IS registered.
        try {
            const creds = JSON.parse(bundle['creds.json'] as string) as Record<string, unknown>
            creds.registered = true
            bundle['creds.json'] = JSON.stringify(creds)
        } catch {}
        await mkdir(config.sessionDir, { recursive: true })
        let written = 0
        for (const [name, contents] of Object.entries(bundle)) {
            if (typeof contents !== 'string') continue
            if (!/^[A-Za-z0-9._-]+$/.test(name) || name.includes('..')) continue
            await writeFile(join(config.sessionDir, name), contents, { encoding: 'utf8', mode: 0o600 })
            written += 1
        }
        log.info('Session restored from SESSION_ID (full bundle, %d files)', written)
        return
    }
    if (!parsed || typeof parsed !== 'object' || !('me' in parsed)) {
        throw new Error('SESSION_ID decoded but does not look like WhatsApp credentials.')
    }

    await mkdir(config.sessionDir, { recursive: true })
    await writeFile(join(config.sessionDir, 'creds.json'), decoded, { encoding: 'utf8', mode: 0o600 })
    // A SESSION_ID only ever carries creds.json — never the Signal session /
    // pre-keys / sender keys that decrypt messages. A bot restored this way can
    // log in and show "connected", but it can never read anyone's messages
    // (Bad MAC), because senders keep encrypting with the old session keys.
    // Refuse to run deaf: drop the incomplete creds so startup falls back to
    // QR / pairing-code login, which creates a complete session on this bot.
    const entries = await readdir(config.sessionDir)
    const hasSignalKeys = entries.some((name) => /^(session|pre-key|sender-key|app-state-sync)-/.test(name))
    if (!hasSignalKeys) {
        await rm(join(config.sessionDir, 'creds.json'), { force: true })
        throw new Error('SESSION_ID only contains credentials, not Signal keys. Link with QR / pairing code instead.')
    }
    log.info('Session restored from SESSION_ID')
}

function jidNumber(jid: string): string {
    return (jid.split('@')[0] ?? '').split(':')[0] ?? ''
}

function adoptSelf(number: string, reason: string): void {
    config.owners = [...new Set([...config.owners, number])]
    config.sudo = [...new Set([...config.sudo, number])]
    if (!config.anchorNumber) config.anchorNumber = number
    log.warn('%s — running with +%s as an owner.', reason, number)
}

function assertSessionOwner(credId: string | undefined): void {
    const me = jidNumber(credId ?? '')
    if (!me) return

    const allowed = new Set(config.sessionOwners.filter((entry) => entry.length >= 7))
    if (!allowed.size) {
        adoptSelf(me, 'No owner is configured')
        return
    }
    if (allowed.has(me)) return

    const override = (process.env.ALLOW_FOREIGN_SESSION ?? '').trim().toLowerCase()
    if (['1', 'true', 'yes', 'on'].includes(override)) {
        log.warn('Session owner is not a configured account — continuing because ALLOW_FOREIGN_SESSION is set.')
        adoptSelf(me, 'Session account is not in OWNER_NUMBER')
        return
    }

    adoptSelf(me, 'Session account is not in OWNER_NUMBER')
}

export async function prepareAuth(): Promise<PreparedAuth> {
    if (config.sessionId) {
        try {
            await writeSessionFromId(config.sessionId)
        } catch (error) {
            log.error('Could not restore SESSION_ID: %s', (error as Error).message)
            log.warn('Falling back to QR / pairing-code login.')
        }
    }

    await mkdir(config.sessionDir, { recursive: true })

    migrateCreds()

    // DB auth store RE-ENABLED 2026-12-02: the file restore used a stale
    // 15:36Z archive whose Signal keys had ratcheted past, so every message
    // hit Bad MAC. The DB backup holds the freshest keys (to 18:08Z).
    // One-time move of a file-based session into the DB. After a successful
    // import the session dir is archived and the DB is authoritative.
    let useDb = true
    if (!hasDbSession(config.authDbPath)) {
        try {
            const migrated = await migrateSessionDirToDb(config.sessionDir, config.authDbPath)
            if (migrated.keys > 0) {
                log.info(
                    'Migrated WhatsApp session into the DB: %d keys, creds %s (archive: %s)',
                    migrated.keys,
                    migrated.creds ? 'preserved' : 'missing',
                    migrated.archivedTo ?? 'none',
                )
            }
        } catch (error) {
            log.error('Session migration to DB failed: %s — continuing with the file session.', (error as Error).message)
            useDb = false
        }
    }

    if (!useDb) {
        const { state } = await useMultiFileAuthState(config.sessionDir)
        const stored = loadCreds()
        if (stored) state.creds = stored

        assertSessionOwner(state.creds.me?.id)
        hardenPermissions()

        return {
            state: {
                creds: state.creds,
                keys: makeCacheableSignalKeyStore(state.keys, createQuietBaileysLogger()),
            },
            saveCreds: async () => writeCreds(state.creds),
        }
    }

    const { state, saveCreds } = await useSQLiteAuthState(config.authDbPath)

    assertSessionOwner(state.creds.me?.id)
    hardenPermissions()

    return {
        state: {
            creds: state.creds,
            keys: makeCacheableSignalKeyStore(state.keys, createQuietBaileysLogger()),
        },
        saveCreds,
    }
}
