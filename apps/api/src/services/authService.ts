import {
  AuthResponse,
  BCRYPT_ROUNDS,
  JWT_EXPIRES_IN_SECONDS,
  LoginRequest,
  SignupRequest,
  UserDto,
} from '@virallens/shared';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { env } from '../config/env';
import { query } from '../db/pool';
import { AppError } from '../utils/errors';

interface UserRow {
  id: string;
  email: string;
  password_hash: string;
  full_name: string;
  created_at: Date;
}

interface PublicUserRow {
  id: string;
  email: string;
  full_name: string;
  created_at: Date;
}

function mapUserRow(row: PublicUserRow): UserDto {
  return {
    id: row.id,
    email: row.email,
    fullName: row.full_name,
    createdAt: row.created_at.toISOString(),
  };
}

function signAccessToken(user: UserDto): string {
  return jwt.sign({ sub: user.id, email: user.email }, env.JWT_SECRET, {
    algorithm: 'HS256',
    expiresIn: JWT_EXPIRES_IN_SECONDS,
  });
}

function isPgUniqueViolation(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'code' in err &&
    (err as { code?: unknown }).code === '23505'
  );
}

export async function signupUser(input: SignupRequest): Promise<AuthResponse> {
  const normalizedEmail = input.email.trim().toLowerCase();
  const passwordHash = await bcrypt.hash(input.password, BCRYPT_ROUNDS);

  try {
    const result = await query<PublicUserRow>(
      `INSERT INTO users (email, password_hash, full_name)
       VALUES ($1, $2, $3)
       RETURNING id, email, full_name, created_at`,
      [normalizedEmail, passwordHash, input.fullName.trim()]
    );

    const row = result.rows[0];
    if (!row) {
      throw new AppError(500, 'INTERNAL_ERROR', 'Failed to create user');
    }

    const user = mapUserRow(row);
    const accessToken = signAccessToken(user);

    return {
      accessToken,
      expiresInSeconds: JWT_EXPIRES_IN_SECONDS,
      user,
    };
  } catch (err) {
    if (isPgUniqueViolation(err)) {
      throw new AppError(409, 'EMAIL_ALREADY_EXISTS', 'An account with this email already exists');
    }
    throw err;
  }
}

export async function loginUser(input: LoginRequest): Promise<AuthResponse> {
  const normalizedEmail = input.email.trim().toLowerCase();

  const result = await query<UserRow>(
    `SELECT id, email, password_hash, full_name, created_at
     FROM users
     WHERE LOWER(email) = LOWER($1)
     LIMIT 1`,
    [normalizedEmail]
  );

  const row = result.rows[0];
  if (!row) {
    throw new AppError(401, 'INVALID_CREDENTIALS', 'Invalid email or password');
  }

  const passwordValid = await bcrypt.compare(input.password, row.password_hash);
  if (!passwordValid) {
    throw new AppError(401, 'INVALID_CREDENTIALS', 'Invalid email or password');
  }

  const user = mapUserRow(row);
  const accessToken = signAccessToken(user);

  return {
    accessToken,
    expiresInSeconds: JWT_EXPIRES_IN_SECONDS,
    user,
  };
}

export async function getUserById(userId: string): Promise<UserDto> {
  const result = await query<PublicUserRow>(
    `SELECT id, email, full_name, created_at
     FROM users
     WHERE id = $1
     LIMIT 1`,
    [userId]
  );

  const row = result.rows[0];
  if (!row) {
    throw new AppError(401, 'UNAUTHORIZED', 'User session is no longer valid');
  }

  return mapUserRow(row);
}
