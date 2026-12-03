export type WasmChunk = {
  id: string;
  ordinal: number;
  pageStart: number;
  pageEnd: number;
  text: string;
};

export type ParsedPdf = {
  docId: string;
  pages: number;
  emptyPages: number;
  scanned: boolean;
  diacriticsOk: boolean;
  diacriticsRatio: number;
  textChars: number;
  chunks: WasmChunk[];
};

let initialized = false;

export async function parsePdfInBrowser(file: File): Promise<ParsedPdf> {
  const mod = await import("./wasm/ka_wasm.js");
  if (!initialized) {
    await mod.default();
    initialized = true;
  }
  const bytes = new Uint8Array(await file.arrayBuffer());
  return mod.parse_pdf_to_chunks(bytes) as ParsedPdf;
}
