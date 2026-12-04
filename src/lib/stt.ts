// Force WASM backend for @xenova/transformers to avoid Windows native binary errors
process.env.ONNXRUNTIME_BACKEND = 'wasm';

import 'dotenv/config';
import Groq from 'groq-sdk';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pipeline } from '@xenova/transformers';
import ffmpeg from 'fluent-ffmpeg';
import ffmpegStatic from 'ffmpeg-static';

// Tell fluent-ffmpeg where to find the ffmpeg binary
if (ffmpegStatic) {
  // Use 'as any' to bypass the incorrect type definition in ffmpeg-static
  ffmpeg.setFfmpegPath(ffmpegStatic as any);
}

// Cache the local model so it doesn't download/reload on every request
let localWhisperPipeline: any = null;

async function getLocalWhisper() {
  if (!localWhisperPipeline) {
    console.log('[STT] Loading local Whisper model (Xenova/whisper-tiny)... This may take a moment on first run.');
    localWhisperPipeline = await pipeline('automatic-speech-recognition', 'Xenova/whisper-tiny');
  }
  return localWhisperPipeline;
}

async function transcribeLocal(audioBuffer: Buffer): Promise<string> {
  const tempOggPath = path.join(os.tmpdir(), `fareeq-in-${Date.now()}.ogg`);
  const tempWavPath = path.join(os.tmpdir(), `fareeq-out-${Date.now()}.wav`);

  try {
    // 1. Save original WhatsApp OGG file
    fs.writeFileSync(tempOggPath, audioBuffer);

    // 2. Convert OGG to WAV using FFmpeg (16kHz, mono - required by Whisper)
    await new Promise((resolve, reject) => {
      ffmpeg(tempOggPath)
        .toFormat('wav')
        .audioFrequency(16000)
        .audioChannels(1)
        .on('end', resolve)
        .on('error', reject)
        .save(tempWavPath);
    });

    // 3. Load the local model (WASM backend)
    const whisper = await getLocalWhisper();

    // 4. Transcribe
    console.log('[STT] Transcribing locally...');
    const result = await whisper(tempWavPath, {
      language: 'ar', // Force Arabic/Urdu for better accuracy locally
      task: 'transcribe',
    });

    return result.text;
  } catch (error) {
    console.error('[STT] Local transcription error:', error);
    throw error;
  } finally {
    // Cleanup temp files
    if (fs.existsSync(tempOggPath)) fs.unlinkSync(tempOggPath);
    if (fs.existsSync(tempWavPath)) fs.unlinkSync(tempWavPath);
  }
}

export async function transcribeAudio(audioBuffer: Buffer): Promise<string> {
  const apiKey = process.env.GROQ_API_KEY;
  
  // 1. Try Groq (Cloud API) First
  if (apiKey) {
    try {
      const groq = new Groq({ apiKey });
      const tempFilePath = path.join(os.tmpdir(), `fareeq-audio-${Date.now()}.ogg`);
      fs.writeFileSync(tempFilePath, audioBuffer);

      console.log('[STT] Transcribing with Groq (Cloud)...');
      const transcription = await groq.audio.transcriptions.create({
        file: fs.createReadStream(tempFilePath),
        model: 'whisper-large-v3-turbo',
      });

      fs.unlinkSync(tempFilePath);
      return transcription.text;
    } catch (error) {
      console.warn('[STT] Groq failed. Falling back to local model...', error);
    }
  } else {
    console.log('[STT] No GROQ_API_KEY found. Using local model...');
  }

  // 2. Fallback to Local Model
  return await transcribeLocal(audioBuffer);
}