import { username, password } from '../apps/control-plane/src/security.ts';
import { randomUUID } from 'node:crypto';
import argon2 from 'argon2';
import { z } from 'zod';
import type { Pool } from 'pg';

const profile = z.object({ username, password, role: z.enum(['admin', 'user']) });

async function main() {
  let pool: Pool | undefined;
  try {
    let input = '';
    for await (const chunk of process.stdin) {
      input += chunk;
      if (input.length > 8192) {
        process.stderr.write('Слишком большой запрос создания профиля.\n');
        process.exitCode = 2;
        return;
      }
    }
    let data: unknown;
    try {
      data = JSON.parse(input);
    } catch {
      process.stderr.write('Некорректный запрос создания профиля.\n');
      process.exitCode = 2;
      return;
    }
    const parsed = profile.safeParse(data);
    if (!parsed.success) {
      const field = parsed.error.issues[0]?.path[0];
      const message = field === 'password'
        ? 'Пароль: 12–256 символов, буквы и хотя бы одна цифра или знак.'
        : field === 'username'
          ? 'Логин: 3–40 символов, латинские буквы, цифры, _, . или -; первый символ — буква или цифра.'
          : 'Некорректные параметры профиля.';
      process.stderr.write(message + '\n');
      process.exitCode = 2;
      return;
    }

    // Validate before loading credentials or connecting to PostgreSQL.
    const db = await import('../packages/db/index.ts');
    pool = db.pool;
    await db.migrate();
    const v = parsed.data;
    const hashed = await argon2.hash(v.password, {
      type: argon2.argon2id, memoryCost: 65536, timeCost: 3,
    });
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        'INSERT INTO users(id,username,password_hash,role) VALUES($1,$2,$3,$4) ON CONFLICT(username) DO UPDATE SET password_hash=EXCLUDED.password_hash,disabled=false,updated_at=now()',
        [randomUUID(), v.username, hashed, v.role],
      );
      await client.query(
        'DELETE FROM user_sessions WHERE user_id=(SELECT id FROM users WHERE username=$1)',
        [v.username],
      );
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
    console.log('Профиль сохранён. Предыдущие сеансы этого профиля отозваны.');
  } catch {
    // Do not print input, database errors or stack traces containing sensitive data.
    process.stderr.write('Не удалось сохранить профиль. Проверьте доступность платформы и базы данных.\n');
    process.exitCode = 1;
  } finally {
    await pool?.end().catch(() => {});
  }
}

await main();
