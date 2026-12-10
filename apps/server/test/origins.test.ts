import { describe, expect, it } from 'vitest';
import { allowedOrigins } from '../src/http/origins.js';

describe('allowedOrigins', () => {
  it('allows the configured origin', () => {
    expect(allowedOrigins('https://chat.example.com', 'production')).toEqual([
      'https://chat.example.com',
    ]);
  });

  it('never widens the allowlist outside local development', () => {
    const origins = allowedOrigins('http://localhost:5173', 'preview');
    expect(origins).toEqual(['http://localhost:5173']);
    expect(origins).not.toContain('http://127.0.0.1:5173');
  });

  it('adds the loopback twin in local development', () => {
    expect(allowedOrigins('http://localhost:5173', 'local').sort()).toEqual([
      'http://127.0.0.1:5173',
      'http://localhost:5173',
    ]);
    expect(allowedOrigins('http://127.0.0.1:5173', 'local').sort()).toEqual([
      'http://127.0.0.1:5173',
      'http://localhost:5173',
    ]);
  });

  it('adds nothing when the local origin is not a loopback name', () => {
    expect(allowedOrigins('https://chat.example.com', 'local')).toEqual([
      'https://chat.example.com',
    ]);
  });
});
