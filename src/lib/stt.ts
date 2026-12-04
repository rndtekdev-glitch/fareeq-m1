// Force WASM backend for @xenova/transformers to avoid native ONNX runtime binary issues on Windows.
process.env.ONNXRUNTIME_BACKEND = 'wasm';

import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import ffmpegStatic from 'ffmpeg-static';
import ffmpeg from 'fluent-ffmpeg';
import Groq from 'groq-sdk';
import { createLogger, type Logger } from '../logger.js';

function resolveFfmpegPath(mod: unknown): string | null {
  if (typeof mod === 'string' && mod.length > 0) {
    return mod;
  }
  if (mod !== null && typeof mod === 'object' && 'default' in mod) {
    const def = (mod as { default: unknown }).default;
    return typeof def === 'string' && def.length > 0 ? def : null;
  }
  return null;
}

const resolvedFfmpegPath = resolveFfmpegPath(ffmpegStatic);
if (resolvedFfmpegPath) {
  ffmpeg.setFfmpegPath(resolvedFfmpegPath);
}

type LocalWhisperOutput = { text?: string } | Array<{ text?: string }>;
type LocalWhisperPipeline = (
  audioPath: string,
  options: { language: string; task: string },
) => Promise<LocalWhisperOutput>;

let localWhisperPipeline: LocalWhisperPipeline | null = null;

async function safeUnlink(filePath: string): Promise<void> {
  try {
    await unlink(filePath);
  } catch {
    // Best-effort cleanup; ignore missing temporary files.
  }
}

async function getLocalWhisper(log: Logger): Promise<LocalWhisperPipeline> {
  if (!localWhisperPipeline) {
    log.info({ model: 'Xenova/whisper-tiny' }, 'loading local whisper model');
    // Lazy import avoids loading native ONNX bindings at module import time when local STT is unused.
    const { pipeline } = await import('@xenova/transformers');
    const loaded = await pipeline('automatic-speech-recognition', 'Xenova/whisper-tiny');
    localWhisperPipeline = loaded as unknown as LocalWhisperPipeline;
  }
  return localWhisperPipeline;
}

async function convertOggToWav(inputPath: string, outputPath: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    ffmpeg(inputPath)
      .toFormat('wav')
      .audioFrequency(16_000)
      .audioChannels(1)
      .on('end', (): void => resolve())
      .on('error', (err: Error): void => reject(err))
      .save(outputPath);
  });
}

async function transcribeLocal(audioBuffer: Buffer, log: Logger): Promise<string> {
  const suffix = `${Date.now()}-${randomUUID()}`;
  const tempOggPath = path.join(os.tmpdir(), `fareeq-in-${suffix}.ogg`);
  const tempWavPath = path.join(os.tmpdir(), `fareeq-out-${suffix}.wav`);

  try {
    await writeFile(tempOggPath, audioBuffer);
    await convertOggToWav(tempOggPath, tempWavPath);

    const whisper = await getLocalWhisper(log);
    log.info({ provider: 'local', byteLength: audioBuffer.length }, 'transcribing audio');
    const result = await whisper(tempWavPath, {
      language: 'ar',
      task: 'transcribe',
    });

    const text = Array.isArray(result) ? result[0]?.text : result.text;
    return typeof text === 'string' ? text : '';
  } catch (err: unknown) {
    log.error(
      {
        provider: 'local',
        errorName: err instanceof Error ? err.name : 'UnknownError',
      },
      'local transcription failed',
    );
    throw err;
  } finally {
    await Promise.all([safeUnlink(tempOggPath), safeUnlink(tempWavPath)]);
  }
}

/**
 * Transcribes an inbound WhatsApp voice note buffer to text.
 * Attempts cloud transcription via Groq Whisper first when `GROQ_API_KEY` is configured,
 * falling back to the local WASM Whisper model if Groq fails or is unconfigured.
 *
 * @param audioBuffer - Raw OGG/Opus audio bytes downloaded from Meta.
 * @param log - Optional Pino logger instance (never logs transcription contents).
 * @returns The transcribed text string.
 */
export async function transcribeAudio(
  audioBuffer: Buffer,
  log: Logger = createLogger(),
): Promise<string> {
  const apiKey = process.env.GROQ_API_KEY;

  if (apiKey) {
    const tempFilePath = path.join(
      os.tmpdir(),
      `fareeq-audio-${Date.now()}-${randomUUID()}.ogg`,
    );
    try {
      const groq = new Groq({ apiKey });
      await writeFile(tempFilePath, audioBuffer);

      log.info({ provider: 'groq', byteLength: audioBuffer.length }, 'transcribing audio');
      const transcription = await groq.audio.transcriptions.create({
        file: createReadStream(tempFilePath),
        model: 'whisper-large-v3-turbo',
      });

      return transcription.text;
    } catch (err: unknown) {
      log.warn(
        {
          provider: 'groq',
          errorName: err instanceof Error ? err.name : 'UnknownError',
        },
        'groq transcription failed; falling back to local model',
      );
    } finally {
      await safeUnlink(tempFilePath);
    }
  } else {
    log.info({ provider: 'local' }, 'GROQ_API_KEY not configured; using local STT model');
  }

  return transcribeLocal(audioBuffer, log);
}
