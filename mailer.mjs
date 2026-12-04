/**
 * Garage Drive — Cliente SMTP mínimo (zero dependências)
 * - TLS implícito (porta 465) ou STARTTLS obrigatório (587/25); só aceita texto puro em localhost (testes)
 * - AUTH PLAIN/LOGIN, MIME multipart/alternative + multipart/related (imagens inline por CID)
 */

import crypto from 'node:crypto';
import net from 'node:net';
import os from 'node:os';
import tls from 'node:tls';

const TIMEOUT_MS = 30_000;

function encodeHeaderWord(text) {
  const s = String(text || '');
  return /^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${Buffer.from(s, 'utf8').toString('base64')}?=`;
}

function formatAddress(email, name = '') {
  return name ? `${encodeHeaderWord(name.replace(/"/g, ''))} <${email}>` : `<${email}>`;
}

function wrapBase64(buf) {
  return Buffer.from(buf).toString('base64').replace(/.{1,76}/g, '$&\r\n');
}

export function isValidEmail(email) {
  return /^[^\s@<>()",;]+@[^\s@<>()",;]+\.[^\s@<>()",;]+$/.test(String(email || ''));
}

export function buildMimeMessage({ from, fromName, to, subject, html, text, inline = [] }) {
  const alt = `alt_${crypto.randomBytes(8).toString('hex')}`;
  const rel = `rel_${crypto.randomBytes(8).toString('hex')}`;
  const domain = String(from).split('@')[1] || 'localhost';
  const headers = [
    `From: ${formatAddress(from, fromName)}`,
    `To: ${to.map((t) => formatAddress(t)).join(', ')}`,
    `Subject: ${encodeHeaderWord(subject)}`,
    `Date: ${new Date().toUTCString()}`,
    `Message-ID: <${crypto.randomUUID()}@${domain}>`,
    'MIME-Version: 1.0',
    `Content-Type: multipart/related; boundary="${rel}"`,
  ];
  const body = [
    `--${rel}`,
    `Content-Type: multipart/alternative; boundary="${alt}"`,
    '',
    `--${alt}`,
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    wrapBase64(Buffer.from(text || '', 'utf8')),
    `--${alt}`,
    'Content-Type: text/html; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    wrapBase64(Buffer.from(html || '', 'utf8')),
    `--${alt}--`,
    '',
  ];
  for (const part of inline) {
    body.push(
      `--${rel}`,
      `Content-Type: ${part.contentType}`,
      'Content-Transfer-Encoding: base64',
      `Content-ID: <${part.cid}>`,
      `Content-Disposition: inline; filename="${part.filename || part.cid}"`,
      '',
      wrapBase64(part.content)
    );
  }
  body.push(`--${rel}--`, '');
  return `${headers.join('\r\n')}\r\n\r\n${body.join('\r\n')}`;
}

// Conversa SMTP linha a linha (respostas multilinha "250-...")
function createSession(socket) {
  let buffer = '';
  let waiting = null;
  const lines = [];
  const onData = (chunk) => {
    buffer += chunk.toString('utf8');
    let idx;
    while ((idx = buffer.indexOf('\r\n')) >= 0) {
      lines.push(buffer.slice(0, idx));
      buffer = buffer.slice(idx + 2);
    }
    flush();
  };
  const flush = () => {
    if (!waiting) return;
    const endIdx = lines.findIndex((l) => /^\d{3} /.test(l) || /^\d{3}$/.test(l));
    if (endIdx < 0) return;
    const reply = lines.splice(0, endIdx + 1);
    const { resolve } = waiting;
    waiting = null;
    resolve({ code: Number(reply[reply.length - 1].slice(0, 3)), lines: reply });
  };
  const attach = (s) => {
    s.on('data', onData);
  };
  attach(socket);
  return {
    attach,
    detach: (s) => s.removeListener('data', onData),
    read: () =>
      new Promise((resolve, reject) => {
        waiting = { resolve, reject };
        flush();
      }),
    fail: (err) => {
      if (waiting) {
        waiting.reject(err);
        waiting = null;
      }
    },
  };
}

export async function sendMail(smtp, message) {
  const { host, port = 465, user, pass } = smtp;
  const implicitTls = Number(port) === 465 || smtp.secure === true;
  const isLocal = ['127.0.0.1', 'localhost', '::1'].includes(host);
  const to = (Array.isArray(message.to) ? message.to : [message.to]).filter(isValidEmail);
  if (!to.length) throw new Error('Nenhum destinatário válido.');
  if (!isValidEmail(message.from)) throw new Error('Remetente inválido.');

  let socket = implicitTls
    ? tls.connect({ host, port: Number(port), servername: host })
    : net.connect({ host, port: Number(port) });
  socket.setTimeout(TIMEOUT_MS);
  const session = createSession(socket);
  const onError = (err) => session.fail(err);
  socket.on('error', onError);
  socket.on('timeout', () => {
    session.fail(new Error('Tempo esgotado conversando com o servidor SMTP.'));
    socket.destroy();
  });

  const send = (line) => socket.write(`${line}\r\n`);
  const expect = async (codes, step) => {
    const reply = await session.read();
    if (!codes.includes(reply.code)) {
      throw new Error(`SMTP recusou ${step}: ${reply.lines.join(' ').slice(0, 200)}`);
    }
    return reply;
  };
  const ehloName = os.hostname().replace(/[^a-zA-Z0-9.-]/g, '') || 'localhost';

  try {
    await expect([220], 'a conexão');
    send(`EHLO ${ehloName}`);
    let ehlo = await expect([250], 'o EHLO');

    if (!implicitTls) {
      const canStartTls = ehlo.lines.some((l) => /STARTTLS/i.test(l));
      if (canStartTls) {
        send('STARTTLS');
        await expect([220], 'o STARTTLS');
        session.detach(socket);
        socket.removeListener('error', onError);
        socket = tls.connect({ socket, servername: host });
        socket.setTimeout(TIMEOUT_MS);
        socket.on('error', onError);
        session.attach(socket);
        await new Promise((resolve, reject) => {
          socket.once('secureConnect', resolve);
          socket.once('error', reject);
        });
        send(`EHLO ${ehloName}`);
        ehlo = await expect([250], 'o EHLO após TLS');
      } else if (!isLocal) {
        throw new Error('O servidor SMTP não oferece TLS. Use a porta 465 ou 587 com STARTTLS.');
      }
    }

    if (user) {
      const authLine = ehlo.lines.find((l) => /AUTH/i.test(l)) || '';
      if (/PLAIN/i.test(authLine) || !/LOGIN/i.test(authLine)) {
        send(`AUTH PLAIN ${Buffer.from(`\0${user}\0${pass}`, 'utf8').toString('base64')}`);
        await expect([235], 'o login (usuário ou senha do SMTP incorretos?)');
      } else {
        send('AUTH LOGIN');
        await expect([334], 'o AUTH LOGIN');
        send(Buffer.from(user, 'utf8').toString('base64'));
        await expect([334], 'o usuário');
        send(Buffer.from(pass, 'utf8').toString('base64'));
        await expect([235], 'o login (usuário ou senha do SMTP incorretos?)');
      }
    }

    send(`MAIL FROM:<${message.from}>`);
    await expect([250], 'o remetente');
    for (const rcpt of to) {
      send(`RCPT TO:<${rcpt}>`);
      await expect([250, 251], `o destinatário ${rcpt}`);
    }
    send('DATA');
    await expect([354], 'o envio');
    const mime = buildMimeMessage({ ...message, to });
    // dot-stuffing (RFC 5321 §4.5.2)
    socket.write(`${mime.replace(/\r\n\./g, '\r\n..')}\r\n.\r\n`);
    await expect([250], 'a mensagem');
    send('QUIT');
    return { accepted: to };
  } finally {
    socket.end();
  }
}
