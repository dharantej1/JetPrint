import type { FilePrintSettings, KioskRecord, PrinterProfile } from './types.js';

export function readProfiles(value: unknown): PrinterProfile[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) return [];
  return value.flatMap((p) => {
    if (!p || !Array.isArray(p.sizes) || !p.sizes.every((s: unknown) => typeof s === 'string'))
      return [];
    return [
      { sizes: p.sizes, bw: p.bw === true, color: p.color === true, duplex: p.duplex === true },
    ];
  });
}

export function canPrint(kiosk: KioskRecord, settings: FilePrintSettings): boolean {
  const size = settings.paperSize ?? 'A4';
  if (!(kiosk.supportedPaperSizes ?? ['A4']).includes(size)) return false;
  if (settings.color && kiosk.supportsColor === false) return false;
  if (!kiosk.printerProfiles) return settings.duplex === '1-sided';
  return kiosk.printerProfiles.some(
    (p) =>
      p.sizes.includes(size) &&
      (settings.color ? p.color : p.bw) &&
      (settings.duplex === '1-sided' || p.duplex),
  );
}
