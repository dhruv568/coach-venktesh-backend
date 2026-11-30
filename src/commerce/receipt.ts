import PDFDocument from 'pdfkit';
import type { PurchaseReceipt } from '../generated/prisma/client.js';
export async function receiptPdf(receipt: PurchaseReceipt, status: string): Promise<Buffer> {
  const doc = new PDFDocument({ size: 'A4', margin: 48 });
  const chunks: Buffer[] = [];
  const done = new Promise<Buffer>((resolve, reject) => { doc.on('data', c => chunks.push(c)); doc.on('end', () => resolve(Buffer.concat(chunks))); doc.on('error', reject); });
  doc.rect(0, 0, 595, 135).fill('#42144F');
  doc.fillColor('#D8A83E').fontSize(22).text('Coach Dr.Venktesh', 48, 40);
  doc.fillColor('#FFF9ED').fontSize(12).text('Spiritual Angel Healer', 48, 72);
  doc.fillColor('#42144F').fontSize(21).text('Purchase receipt', 48, 165);
  doc.moveDown().fontSize(10);
  const rows: [string, string][] = [ ['Receipt number', receipt.number], ['Purchase date (UTC)', receipt.issuedAt.toISOString()], ['Customer', receipt.customerLabel], ['Purchase', receipt.title], ['Verified amount', `${receipt.currency} ${(receipt.amountMinor / 100).toFixed(2)}`], ['Payment reference', receipt.paymentReference], ['Payment status', status], ['Tax information', receipt.taxInformation ?? 'Not configured; no tax amount represented'] ];
  for (const [label, value] of rows) { doc.fillColor('#666666').text(label); doc.fillColor('#42144F').fontSize(12).text(value, { width: 490 }); doc.moveDown(0.8).fontSize(10); }
  doc.moveDown().fillColor('#666666').fontSize(10).text('This application purchase receipt is not a tax invoice and does not replace the receipt issued by Apple, Google Play or your payment provider.', { width: 490 });
  doc.end(); return done;
}
