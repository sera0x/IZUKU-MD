import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ari } from '../../bot/registry.js'
import { convert, mediaSeconds } from '../../bot/helpers.js'

const MAX_INPUT_BYTES = 25 * 1024 * 1024
const MAX_VIDEO_BYTES = 100 * 1024 * 1024
const MAX_SIDE = 4096

const extensionFor = (mimetype: string): string => {
    if (mimetype.includes('png')) return 'png'
    if (mimetype.includes('webp')) return 'webp'
    if (mimetype.includes('gif')) return 'gif'
    return 'jpg'
}

ari({
    name: 'iupscale',
    description: 'Enlarge an image 2x/4x, or make a video Status-ready 1080x1920',
    category: 'tools',
    aliases: ['upscale', 'hd'],
    usage: 'upscale [2|4] — reply to an image, or a video sent as document for raw quality',
    cooldownMs: 5000,
    run: async (ctx) => {
        const factor = ctx.args[0] === '4' ? 4 : 2
        const media = await ctx.downloadQuoted()
        if (!media || (!media.mimetype.startsWith('image/') && !media.mimetype.startsWith('video/'))) {
            await ctx.reply('Reply to an image or video with ' + ctx.prefix + 'upscale. Send video as document first for raw quality 🛑')
            return
        }
        if (media.mimetype.startsWith('video/')) {
            if (media.buffer.byteLength > MAX_VIDEO_BYTES) {
                await ctx.reply('That video is too large to upscale. 🛑')
                return
            }
            await ctx.react('⏳')
            try {
                const ext = media.mimetype.includes('quicktime') ? 'mov' : 'mp4'
                const dir = await mkdtemp(join(tmpdir(), 'izuku-upscale-'))
                let seconds = 0
                try {
                    const probe = join(dir, `probe.${ext}`)
                    await writeFile(probe, media.buffer)
                    seconds = (await mediaSeconds(probe)) ?? 0
                } finally {
                    await rm(dir, { recursive: true, force: true })
                }
                const parts = Math.max(1, Math.ceil(seconds / 90))
                for (let part = 0; part < parts; part++) {
                    const out = await convert(media.buffer, ext, 'mp4', [
                        '-ss', String(part * 90), '-t', '90',
                        '-vf',
                        'scale=1080:1920:force_original_aspect_ratio=decrease:flags=lanczos,pad=1080:1920:(ow-iw)/2:(oh-ih)/2,unsharp=5:5:0.6:5:5:0,fps=30,format=yuv420p',
                        '-c:v', 'libx264', '-preset', 'veryfast', '-threads', '1', '-crf', '17',
                        '-maxrate', '12M', '-bufsize', '24M', '-profile:v', 'high', '-level', '4.1',
                        '-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-movflags', '+faststart',
                    ])
                    await ctx.sock.sendMessage(
                        ctx.chat,
                        { video: out, mimetype: 'video/mp4', caption: parts > 1 ? `🎬 *Status-ready 1080x1920 — part ${part + 1}/${parts}*` : '🎬 *Status-ready 1080x1920*' },
                        { quoted: ctx.msg },
                    )
                }
                await ctx.react('✅')
            } catch (error) {
                await ctx.react('🛑')
                await ctx.reply(`Upscale failed: ${(error as Error).message} 🛑`)
            }
            return
        }
        if (media.buffer.byteLength > MAX_INPUT_BYTES) {
            await ctx.reply('That image is too large to upscale. 🛑')
            return
        }

        await ctx.react('⏳')
        try {

            const out = await convert(media.buffer, extensionFor(media.mimetype), 'png', [
                '-vf',
                `scale=min(iw*${factor}\\,${MAX_SIDE}):-2:flags=lanczos,unsharp=5:5:0.6:5:5:0`,
            ])
            await ctx.sock.sendMessage(
                ctx.chat,
                { image: out, caption: `🖼️ *Upscaled ${factor}x*` },
                { quoted: ctx.msg },
            )
            await ctx.react('✅')
        } catch (error) {
            await ctx.react('🛑')
            await ctx.reply(`Upscale failed: ${(error as Error).message} 🛑`)
        }
    },
})
