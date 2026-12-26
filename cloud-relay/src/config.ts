import path from 'node:path';
import dotenv from 'dotenv';

dotenv.config();

export interface RelayConfig {
  port: number;
  publicUrl: string;
  uploadDir: string;
  fileTtlMs: number;
  defaultBwPricePaise: number;
  defaultColorPricePaise: number;
  devMode: boolean;
}

export function loadConfig(overrides: Partial<RelayConfig> = {}): RelayConfig {
  return {
    port: overrides.port ?? Number(process.env.PORT || 3000),
    publicUrl: (overrides.publicUrl ?? (process.env.PUBLIC_URL || '')).replace(/\/+$/, ''),
    uploadDir:
      overrides.uploadDir ??
      path.resolve(process.cwd(), process.env.UPLOAD_DIR || 'uploads'),
    fileTtlMs: overrides.fileTtlMs ?? Number(process.env.FILE_TTL_MS || 60 * 60 * 1000), // 1 hour
    defaultBwPricePaise:
      overrides.defaultBwPricePaise ?? Number(process.env.DEFAULT_BW_PRICE_PAISE || 200), // ₹2.00
    defaultColorPricePaise:
      overrides.defaultColorPricePaise ?? Number(process.env.DEFAULT_COLOR_PRICE_PAISE || 1000), // ₹10.00
    devMode: overrides.devMode ?? (process.env.DEV_MODE === 'true'),
  };
}
