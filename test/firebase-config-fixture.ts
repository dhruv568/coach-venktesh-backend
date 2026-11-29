import { ConfigService } from '@nestjs/config';

// Explicit empty values also block application-level process.env fallbacks.
export function firebaseTestConfig(values: Record<string, string> = {}): ConfigService {
  const config = new ConfigService({
    FIREBASE_ENABLED: 'false',
    GOOGLE_APPLICATION_CREDENTIALS: '',
    FIREBASE_PROJECT_ID: '',
    FIREBASE_CLIENT_EMAIL: '',
    FIREBASE_PRIVATE_KEY: '',
    ...values,
  });
  return config;
}
