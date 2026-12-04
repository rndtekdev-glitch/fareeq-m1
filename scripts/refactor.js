import fs from 'node:fs/promises';

async function refactorFile(filePath) {
  try {
    console.log(`[+] Reading file: ${filePath}...`);
    const code = await fs.readFile(filePath, 'utf-8');

    console.log('[+] Sending to Local AI (qwen2.5-coder:7b). Please wait, this may take a minute...');

    const prompt = `Act as a Senior TypeScript Engineer. Refactor the following code to be highly professional, clean, and modular.
Remove redundant or obvious comments. KEEP essential security comments in professional English.
Add professional JSDoc comments to exported functions. Ensure strict TypeScript typing.
IMPORTANT: Return ONLY the raw TypeScript code. Do NOT wrap it in markdown backticks. Do NOT add any explanations.
Here is the code:\n\n${code}`;

    const response = await fetch('http://localhost:11434/api/generate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'qwen2.5-coder:7b',
        prompt,
        stream: false,
      }),
    });

    if (!response.ok) {
      throw new Error(`Ollama Error: ${response.status} ${response.statusText}`);
    }

    const data = await response.json();
    let refactoredCode = data.response;

    // Strip markdown fences if the model ignored instructions
    refactoredCode = refactoredCode
      .replace(/^\s*```(?:typescript|ts)?\s*\n/, '')
      .replace(/\n```\s*$/, '');

    if (!refactoredCode || refactoredCode.trim().length === 0) {
      throw new Error('Empty response from Ollama. Model may have failed.');
    }

    const newFilePath = filePath.replace(/\.ts$/, '.refactored.ts');
    await fs.writeFile(newFilePath, refactoredCode, 'utf-8');

    console.log(`[OK] Refactored code saved to: ${newFilePath}`);
    console.log('[!] Compare original vs refactored before replacing.');
  } catch (error) {
    console.error('[ERR]', error.message);
    console.log('Make sure Ollama is running (ollama list should work).');
    process.exitCode = 1;
  }
}

const targetFile = process.argv[2];
if (!targetFile) {
  console.log('[ERR] Please provide a file path. Example: node scripts/refactor.js src/core/policy.ts');
  process.exit(1);
}

await refactorFile(targetFile);