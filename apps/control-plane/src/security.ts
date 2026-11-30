import { createHash, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
export const uuid=z.string().uuid();
export const username=z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{2,39}$/);
// The interactive CLI and existing password contract count UTF-16 code units.
export const password=z.string().refine(value=>value.length>=12 && value.length<=256).refine(v=>/[a-zA-Zа-яА-Я]/.test(v)&&/[^a-zA-Zа-яА-Я]/.test(v),'Пароль: минимум 12 символов, буквы и цифры или знаки');
export const hash=(s:string)=>createHash('sha256').update(s).digest('hex');
export const equal=(a:unknown,b:string)=>typeof a==='string'&&Buffer.byteLength(a)===Buffer.byteLength(b)&&timingSafeEqual(Buffer.from(a),Buffer.from(b));
export function fault(status:number,message:string):never{throw Object.assign(new Error(message),{statusCode:status});}
