// Define a senha do painel SEM ela aparecer em chat, arquivo ou histórico.
// Uso (no terminal, na raiz do repositório):  node painel/definir-senha.mjs
// Gera o hash PBKDF2 (compatível com o Worker) e o envia como segredo ADMIN_PASSWORD_HASH.
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import readline from 'node:readline';

function perguntaOculta(texto) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    rl._writeToOutput = (s) => { if (s.includes(texto)) rl.output.write(s); else rl.output.write(''); };
    rl.question(texto, (v) => { rl.close(); process.stdout.write('\n'); resolve(v); });
  });
}

const senha = await perguntaOculta('Nova senha do painel (mín. 12 caracteres): ');
if (senha.length < 12) { console.error('Senha curta demais.'); process.exit(1); }
const repete = await perguntaOculta('Repita a senha: ');
if (senha !== repete) { console.error('As senhas não conferem.'); process.exit(1); }

const salt = crypto.randomBytes(16);
const hash = crypto.pbkdf2Sync(senha, salt, 100000, 32, 'sha256');
const encoded = ['pbkdf2', 100000, salt.toString('hex'), hash.toString('hex')].join('.');

const p = spawn('npx', ['wrangler', 'secret', 'put', 'ADMIN_PASSWORD_HASH'], { stdio: ['pipe', 'inherit', 'inherit'], shell: true });
p.stdin.end(encoded);
p.on('exit', (c) => process.exit(c ?? 1));
