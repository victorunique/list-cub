/**
 * Client-side photo compression & EXIF stripping (FR-PHOTO-01, TDD §7.2).
 * - Corrects orientation via createImageBitmap
 * - Resizes longest edge to <= 1280px (never upscales)
 * - Prefers WebP, falls back to JPEG
 * - Targets 100–300 KiB; hard application limit 512 KiB
 * - Re-encoding via Canvas strips all EXIF/GPS metadata
 */

export const MAX_PHOTO_EDGE = 1280;
export const MAX_PHOTO_BYTES = 512 * 1024;
export const TARGET_PHOTO_BYTES = 280 * 1024;

export interface CompressedPhoto {
  blob: Blob;
  mime: string;
  byteLength: number;
}

export async function compressPhotoFile(file: File): Promise<CompressedPhoto> {
  if (!file.type.startsWith('image/') || file.type === 'image/svg+xml') {
    throw new Error('Unsupported image format. Please choose a JPEG, PNG, or WebP photo.');
  }

  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
  } catch {
    throw new Error('Could not decode that image. Try another photo.');
  }

  try {
    const scale = Math.min(1, MAX_PHOTO_EDGE / Math.max(bitmap.width, bitmap.height));
    const width = Math.max(1, Math.round(bitmap.width * scale));
    const height = Math.max(1, Math.round(bitmap.height * scale));

    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      throw new Error('Canvas is unavailable in this browser.');
    }
    ctx.drawImage(bitmap, 0, 0, width, height);

    const qualities = [0.82, 0.72, 0.6, 0.48, 0.36];
    const mimes = ['image/webp', 'image/jpeg'];

    let bestBlob: Blob | null = null;

    for (const mime of mimes) {
      for (const q of qualities) {
        const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, mime, q));
        if (!blob || blob.type !== mime) {
          break; // Browser does not support encoding this mime
        }
        if (!bestBlob || blob.size < bestBlob.size) {
          bestBlob = blob;
        }
        if (blob.size <= TARGET_PHOTO_BYTES) {
          return { blob, mime: blob.type, byteLength: blob.size };
        }
      }
      if (bestBlob && bestBlob.size <= MAX_PHOTO_BYTES) {
        return { blob: bestBlob, mime: bestBlob.type, byteLength: bestBlob.size };
      }
    }

    if (bestBlob && bestBlob.size <= MAX_PHOTO_BYTES) {
      return { blob: bestBlob, mime: bestBlob.type, byteLength: bestBlob.size };
    }

    throw new Error('That photo is still over 512 KiB after compression. Please choose a smaller photo.');
  } finally {
    bitmap.close();
  }
}
