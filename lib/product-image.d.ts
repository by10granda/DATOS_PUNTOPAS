export type ProductImageResult = {
  status: number;
  buffer: Buffer | null;
  contentType: string;
};

export function normalizeProductImageName(raw: unknown): string | null;
export function loadProductImage(file: string): Promise<ProductImageResult>;
