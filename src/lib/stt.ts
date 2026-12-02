import 'dotenv/config';
import Groq from 'groq-sdk';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export async function transcribeAudio(audioBuffer: Buffer): Promise<string> {
  const apiKey = process.env.GROQ_API_KEY;
  
  if (!apiKey) {
    console.warn('[STT] GROQ_API_KEY is missing. Returning mock transcription.');
    return "[Mock] This is a simulated voice transcription because Groq API key is missing.";
  }

  const groq = new Groq({ apiKey });
  
  // WhatsApp voice notes are usually .ogg (Opus format)
  const tempFilePath = path.join(os.tmpdir(), `fareeq-audio-${Date.now()}.ogg`);

  try {
    fs.writeFileSync(tempFilePath, audioBuffer);

    const transcription = await groq.audio.transcriptions.create({
      file: fs.createReadStream(tempFilePath),
      model: 'whisper-large-v3-turbo',
      // language: 'ar', // Uncomment this if we strictly want Arabic, otherwise auto-detect works well.
    });

    return transcription.text;
  } catch (error) {
    console.error('Groq STT Error:', error);
    throw error;
  } finally {
    // Clean up the temporary file
    if (fs.existsSync(tempFilePath)) {
      fs.unlinkSync(tempFilePath);
    }
  }
}