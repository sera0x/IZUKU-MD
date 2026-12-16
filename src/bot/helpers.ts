import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { downloadContentFromMessage, getContentType, type proto, type WAMessage } from 'baileys'
import ffmpegPath from 'ffmpeg-static'
import sharp from 'sharp'

const exec = promisify(execFile)

const bundledFfmpeg = ffmpegPath as unknown as string | null
export const FFMPEG = process.env.FFMPEG_PATH || bundledFfmpeg || 'ffmpeg'

export function selfChatJid(sock: { user?: { id?: string } | null }): string {
    const number = (sock.user?.id ?? '').split('@')[0]?.split(':')[0] ?? ''
    return number ? `${number}@s.whatsapp.net` : ''
}

export function withTimeout<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
    return new Promise<T>((resolve) => {
        let done = false
        const finish = (value: T): void => {
            if (done) return
            done = true
            clearTimeout(timer)
            resolve(value)
        }

        const timer = setTimeout(() => finish(fallback), ms)
        timer.unref?.()

        promise.then(
            (value) => finish(value),
            () => finish(fallback),
        )
    })
}

export function jidToNumber(jid: string): string {
    return jid.split('@')[0]?.split(':')[0] ?? ''
}

export function userName(jid: string): string {
    return jidToNumber(jid)
}

export function unwrapMessage(message: proto.IMessage | null | undefined): proto.IMessage | undefined {
    if (!message) return undefined
    const wrapper =
        message.ephemeralMessage ??
        message.viewOnceMessage ??
        message.viewOnceMessageV2 ??
        message.viewOnceMessageV2Extension ??
        message.statusMentionMessage ??
        message.documentWithCaptionMessage ??
        message.deviceSentMessage ??
        message.editedMessage ??
        message.associatedChildMessage ??
        message.groupStatusMessage ??
        message.groupStatusMessageV2
    const inner = wrapper && 'message' in wrapper ? wrapper.message : undefined
    return inner ? unwrapMessage(inner) : message
}

export function messageType(message: proto.IMessage | null | undefined): string | undefined {
    const unwrapped = unwrapMessage(message)
    return unwrapped ? getContentType(unwrapped) : undefined
}

export function extractText(message: proto.IMessage | null | undefined): string {
    const unwrapped = unwrapMessage(message)
    if (!unwrapped) return ''
    return (
        unwrapped.conversation ||
        unwrapped.extendedTextMessage?.text ||
        unwrapped.imageMessage?.caption ||
        unwrapped.videoMessage?.caption ||
        unwrapped.documentMessage?.caption ||
        unwrapped.buttonsResponseMessage?.selectedButtonId ||
        unwrapped.listResponseMessage?.singleSelectReply?.selectedRowId ||
        ''
    )
}

export function contextInfoOf(message: proto.IMessage | null | undefined): proto.IContextInfo | undefined {
    const content = unwrapMessage(message)
    if (!content) return undefined
    return (
        content.extendedTextMessage?.contextInfo ??
        content.imageMessage?.contextInfo ??
        content.videoMessage?.contextInfo ??
        content.documentMessage?.contextInfo ??
        content.stickerMessage?.contextInfo ??
        content.audioMessage?.contextInfo ??
        undefined
    )
}

export interface QuotedMedia {
    message: proto.IMessage
    mimetype: string
    type: 'image' | 'video' | 'audio' | 'document' | 'sticker'
}

export function quotedContext(
    message: proto.IMessage | null | undefined,
): proto.IContextInfo | undefined {
    const direct = contextInfoOf(message)
    if (direct?.quotedMessage) return direct

    const seen = new Set<unknown>()
    const walk = (value: unknown, depth: number): proto.IContextInfo | undefined => {
        if (!value || typeof value !== 'object' || depth > 6 || seen.has(value)) return undefined
        seen.add(value)

        const record = value as Record<string, unknown>
        if (record.quotedMessage && typeof record.quotedMessage === 'object') {
            return record as proto.IContextInfo
        }

        for (const child of Object.values(record)) {
            const found = walk(child, depth + 1)
            if (found) return found
        }
        return undefined
    }

    return walk(message, 0) ?? direct
}

export function quotedMedia(msg: WAMessage): QuotedMedia | null {
    const context = quotedContext(msg.message)
    const quoted = context?.quotedMessage
    if (!quoted) return null

    const unwrapped = unwrapMessage(quoted)
    if (!unwrapped) return null
    const type = getContentType(unwrapped)
    if (!type) return null

    const content = unwrapped[type] as { mimetype?: string } | undefined
    const base = type.replace(/Message$/, '') as QuotedMedia['type']
    if (!['image', 'video', 'audio', 'document', 'sticker'].includes(base)) return null

    return { message: unwrapped, mimetype: content?.mimetype ?? '', type: base }
}

export async function downloadQuotedMedia(msg: WAMessage): Promise<{ buffer: Buffer; mimetype: string } | null> {
    const media = quotedMedia(msg)
    if (!media) return null
    return downloadMedia(media.message, media.type)
}

export async function downloadMedia(
    message: proto.IMessage,
    type: 'image' | 'video' | 'audio' | 'document' | 'sticker',
): Promise<{ buffer: Buffer; mimetype: string }> {
    const key = (`${type}Message`) as keyof proto.IMessage
    const content = message[key] as { mimetype?: string; fileLength?: number } | undefined
    if (!content) throw new Error(`No ${type} content in message`)

    const stream = await downloadContentFromMessage(content as never, type)
    const chunks: Buffer[] = []
    for await (const chunk of stream) {
        chunks.push(chunk as Buffer)
    }

    return { buffer: Buffer.concat(chunks), mimetype: content.mimetype ?? 'application/octet-stream' }
}

export async function convert(buffer: Buffer, inputExt: string, outputExt: string, args: string[]): Promise<Buffer> {
    const dir = await mkdtemp(join(tmpdir(), 'izuku-'))
    const input = join(dir, `input.${inputExt}`)
    const output = join(dir, `output.${outputExt}`)

    try {
        await writeFile(input, buffer)
        await exec(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y', '-i', input, ...args, output], {
            maxBuffer: 32 * 1024 * 1024,
        })
        return await readFile(output)
    } finally {
        await rm(dir, { recursive: true, force: true })
    }
}

export async function mediaSeconds(file: string): Promise<number | null> {
    const parse = (text: string): number | null => {
        const times = [...text.matchAll(/time=(\d+):(\d+):(\d+(?:\.\d+)?)/g)]
        const last = times[times.length - 1]
        if (!last) return null
        return Number(last[1]) * 3600 + Number(last[2]) * 60 + Number(last[3])
    }

    try {
        const { stderr } = await exec(FFMPEG, ['-hide_banner', '-i', file, '-f', 'null', '-'], {
            maxBuffer: 16 * 1024 * 1024,
            timeout: 60_000,
        })
        return parse(stderr)
    } catch (error) {
        const stderr = (error as { stderr?: string }).stderr
        return stderr ? parse(stderr) : null
    }
}

export async function slideshowVideo(
    images: Buffer[],
    audio?: Buffer | null,
    secondsPerImage = 3,
): Promise<Buffer> {
    if (!images.length) throw new Error('No images for the slideshow')
    const dir = await mkdtemp(join(tmpdir(), 'izuku-slides-'))

    try {
        const frames: string[] = []
        for (const [index, image] of images.entries()) {
            const name = `frame${String(index).padStart(3, '0')}.jpg`
            await sharp(image)
                .rotate()
                .resize(720, 1280, { fit: 'contain', background: '#000000' })
                .jpeg({ quality: 88 })
                .toFile(join(dir, name))
            frames.push(join(dir, name))
        }

        let track: string | null = null
        let trackSeconds: number | null = null
        if (audio?.length) {
            track = join(dir, 'audio.mp3')
            await writeFile(track, audio)
            trackSeconds = await mediaSeconds(track)
        }

        const perImage = trackSeconds
            ? Math.min(10, Math.max(1.5, trackSeconds / frames.length))
            : secondsPerImage
        const total = trackSeconds && trackSeconds > 0 ? trackSeconds : perImage * frames.length

        const output = join(dir, 'slideshow.mp4')
        const args = ['-hide_banner', '-loglevel', 'error', '-y']
        for (const frame of frames) args.push('-loop', '1', '-t', perImage.toFixed(3), '-i', frame)
        if (track) args.push('-stream_loop', '-1', '-i', track)

        const filters = [
            ...frames.map((_, index) => `[${index}:v]fps=12,format=yuv420p[v${index}]`),
            `${frames.map((_, index) => `[v${index}]`).join('')}concat=n=${frames.length}:v=1:a=0[v]`,
        ].join(';')

        args.push('-filter_complex', filters, '-map', '[v]')
        if (track) args.push('-map', `${frames.length}:a`, '-c:a', 'aac', '-b:a', '96k')
        else args.push('-an')

        args.push(
            '-c:v',
            'libx264',
            '-preset',
            'ultrafast',
            '-tune',
            'stillimage',
            '-crf',
            '28',
            '-t',
            total.toFixed(3),
            '-movflags',
            '+faststart',
            output,
        )

        await exec(FFMPEG, args, { maxBuffer: 32 * 1024 * 1024, timeout: 120_000 })
        return await readFile(output)
    } finally {
        await rm(dir, { recursive: true, force: true })
    }
}

export const toSticker = (buffer: Buffer, inputExt: string, animated: boolean): Promise<Buffer> =>
    convert(buffer, inputExt, 'webp', [
        ...(animated ? ['-t', '6', '-r', '12'] : []),
        '-vf',
        'scale=512:512:force_original_aspect_ratio=decrease,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=0x00000000',
        '-c:v',
        'libwebp',
        '-preset',
        'default',
        '-an',
        '-vsync',
        '0',
        '-s',
        '512:512',
        '-loop',
        '0',
        '-q:v',
        '60',
    ])

export const toImage = (buffer: Buffer, inputExt: string): Promise<Buffer> =>
    convert(buffer, inputExt, 'png', ['-vf', 'scale=512:512:force_original_aspect_ratio=decrease'])

export const toMp3 = (buffer: Buffer, inputExt: string): Promise<Buffer> =>
    convert(buffer, inputExt, 'mp3', ['-vn', '-ac', '2', '-b:a', '128k'])

const MP4_ARGS = ['-movflags', 'faststart', '-pix_fmt', 'yuv420p', '-crf', '18', '-vf', 'scale=trunc(min(iw\\,640)/2)*2:-2']

async function webpFrameCount(buffer: Buffer): Promise<number> {
    try {
        const metadata = await sharp(buffer, { animated: true }).metadata()
        return metadata.pages ?? 1
    } catch {
        return 0
    }
}

async function webpToGif(buffer: Buffer): Promise<Buffer> {
    return sharp(buffer, { animated: true }).gif().toBuffer()
}

export async function toMp4(buffer: Buffer, inputExt: string): Promise<Buffer> {
    if (inputExt !== 'webp') {
        return convert(buffer, inputExt, 'mp4', MP4_ARGS)
    }

    const pages = await webpFrameCount(buffer)
    if (pages > 1) {

        const gif = await webpToGif(buffer)
        return convert(gif, 'gif', 'mp4', MP4_ARGS)
    }

    try {
        return await convert(buffer, 'webp', 'mp4', MP4_ARGS)
    } catch (error) {

        try {
            const gif = await webpToGif(buffer)
            return await convert(gif, 'gif', 'mp4', MP4_ARGS)
        } catch {
            throw error
        }
    }
}
