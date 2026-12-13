const express = require('express');
const bodyParser = require('body-parser');
const { BrowserWindow } = require('electron');
const WebSocket = require('ws');
const cors = require('cors');
const { ThermalPrinter, PrinterTypes } = require('node-thermal-printer');
const printer = require('@thesusheer/electron-printer');
const net = require('net');

// Locks removed - allow concurrent print jobs
// The printer driver and OS will handle queuing

/**
 * Formats a date object or a valid date string into a DD/MM/YYYY string.
 *
 * @param {Date | string | null | undefined} date The date object or string to format.
 * @returns {string} A string representing the date in DD/MM/YYYY format, or an empty string if the input is falsy.
 * @example
 * // returns "21/08/2025"
 * formatDate('2025-08-21T05:57:15');
 */
const formatDate = (date) => {
  if (!date) return '';
  const d = new Date(date);
  const day = String(d.getDate()).padStart(2, '0');
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const year = String(d.getFullYear()).slice(-2);
  return `${day}/${month}/${year}`;
};

/**
 * Formats a date object or a valid date string into a 12-hour time string with AM/PM.
 *
 * @param {Date | string | null | undefined} time The date object or string to format for its time.
 * @returns {string} A string representing the time (e.g., "5:57 AM"), or an empty string if the input is falsy.
 * @example
 * // returns "5:57 AM"
 * formatTime('2025-08-21T05:57:15');
 *
 * @example
 * // returns "1:30 PM"
 * formatTime('2025-08-21T13:30:00');
 */
const formatTime = (time) => {
  if (!time) return '';
  const d = new Date(time);
  let hours = d.getHours();
  const minutes = String(d.getMinutes()).padStart(2, '0');
  const period = hours >= 12 ? 'PM' : 'AM';
  hours = hours % 12 || 12; // Convert to 12-hour format, handling midnight
  return `${hours}:${minutes} ${period}`;
};

function CommaFormatted(amount) {
  var delimiter = ","; // replace comma if desired
  var a = amount.split('.', 2);
  var d = a[1] || '';
  var i = parseInt(a[0]);
  if (isNaN(i)) { return ''; }
  var minus = '';
  if (i < 0) { minus = '-'; }
  i = Math.abs(i);
  var n = new String(i);
  var a = [];
  while (n.length > 3) {
    var nn = n.substr(n.length - 3);
    a.unshift(nn);
    n = n.substr(0, n.length - 3);
  }
  if (n.length > 0) { a.unshift(n); }
  n = a.join(delimiter);
  if (d.length < 1) { amount = n; }
  else { amount = n + '.' + d; }

  // Remove .00 at the end of values
  amount = amount.replace(/\.00$/, '');

  amount = minus + amount;
  return amount;
}

function CurrencyFormatted(amount, currency = 'BDT') {
  var i = parseFloat(amount);
  if (currency !== 'BDT') {
    i = Math.round(i);
  }
  if (isNaN(i)) { i = 0.00; }
  var minus = '';
  if (i < 0) { minus = '-'; }
  i = Math.abs(i);
  i = parseInt((i + .005) * 100);
  i = i / 100;
  var s = new String(i);

  // Remove .00 at the end of values
  if (s.indexOf('.') >= 0) {
    s = s.replace(/\.00$/, '');
  }

  s = minus + s;
  return s;
}

/**
 * Download or decode an image and convert it to a small, high-contrast PNG buffer
 * suitable for thermal printers (max width ~260px).
 *
 * Accepts:
 * - Data URI (data:image/png;base64,...)
 * - Raw base64 string
 * - http/https URL
 */
async function validateAndConvertImage(imageSource) {
  const sharp = require('sharp'); // npm install sharp
  const http = require('http');
  const https = require('https');

  const fetchBufferFromUrl = (url, redirects = 0) => new Promise((resolve, reject) => {
    const client = url.startsWith('https') ? https : http;
    const req = client.get(url, { timeout: 10000, headers: { 'User-Agent': 'prosystem-print-agent/1.0' } }, (res) => {
      // Handle redirects (up to 3 hops)
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        if (redirects >= 3) return reject(new Error('Too many redirects while fetching logo'));
        return resolve(fetchBufferFromUrl(res.headers.location, redirects + 1));
      }

      if (res.statusCode !== 200) {
        return reject(new Error(`HTTP ${res.statusCode}`));
      }

      const chunks = [];
      let total = 0;
      const maxBytes = 2 * 1024 * 1024; // 2 MB safety cap

      res.on('data', (chunk) => {
        total += chunk.length;
        if (total > maxBytes) {
          req.destroy(new Error('Image too large'));
          return reject(new Error('Image too large'));
        }
        chunks.push(chunk);
      });

      res.on('end', () => resolve(Buffer.concat(chunks)));
    });

    req.on('error', reject);
    req.on('timeout', () => {
      req.destroy();
      reject(new Error('Image download timed out'));
    });
  });

  try {
    let buffer;

    const isUrl = /^https?:\/\//i.test(imageSource);
    if (isUrl) {
      buffer = await fetchBufferFromUrl(imageSource);
    } else {
      // Remove data URI prefix if present
      const base64String = imageSource.includes(',')
        ? imageSource.split(',')[1]
        : imageSource;
      buffer = Buffer.from(base64String, 'base64');
    }

    // Convert to PNG, flatten transparency, and apply threshold for thermal clarity
    const processedBuffer = await sharp(buffer)
      .flatten({ background: '#FFFFFF' }) // remove transparency to avoid inverted artifacts
      .resize({ width: 300, fit: 'inside' })
      .threshold(180) // make it high-contrast for thermal printing
      .png()
      .toBuffer();

    console.log(`Logo prepared: ${processedBuffer.length} bytes (source ~${buffer.length} bytes)`);
    return processedBuffer;
  } catch (error) {
    console.error('Image validation failed:', error);
    return null;
  }
}

function shouldHideReceiptItemSku(data) {
  const displayName = String(data?.displayName || '').trim().toLowerCase();
  return displayName.includes('skinn');
}

/** Parses a value into a finite number, or returns null when it is not usable. */
function toFiniteNumber(value) {
  if (value === null || value === undefined || value === '') return null;

  const raw = typeof value === 'object' && typeof value.toString === 'function'
    ? value.toString()
    : value;

  const parsed = typeof raw === 'number' ? raw : Number(raw);
  return Number.isFinite(parsed) ? parsed : null;
}

/** Rounds to 2 decimals without the classic 1.005 float drift. */
function roundCurrency(value) {
  const parsed = toFiniteNumber(value);
  if (parsed === null) return 0;
  return Math.round((parsed + Number.EPSILON) * 100) / 100;
}

/**
 * Reads the cash tender snapshot the BMS persists under
 * `sale.customFields.cashTendering` when a sale is finalized through the cash
 * tender / change-due step.
 *
 * Presence of the record is the render gate: only tenants with the cash tender
 * feature flag on ever write it, so this stays tenant-agnostic and the thermal
 * receipt matches the browser receipt line for line.
 *
 * Mirrors getSaleCashTendering() in the BMS
 * (features/sales/tenants/tahar-by-optimize/utils/cashTendering.js).
 *
 * @returns {{method: string, methodDetail: string|null, amountDue: number, tendered: number, changeDue: number}|null}
 */
function getSaleCashTendering(data) {
  const record = data?.customFields?.cashTendering;
  if (!record || typeof record !== 'object') return null;

  const tendered = toFiniteNumber(record.tendered);
  if (tendered === null) return null;

  const amountDue = toFiniteNumber(record.amountDue);
  const storedChange = toFiniteNumber(record.changeDue);
  const dueAmount = amountDue === null ? tendered : amountDue;

  return {
    method: record.method ? String(record.method) : 'Cash',
    methodDetail: record.methodDetail ? String(record.methodDetail) : null,
    amountDue: roundCurrency(dueAmount),
    tendered: roundCurrency(tendered),
    changeDue: storedChange === null
      ? roundCurrency(Math.max(0, roundCurrency(tendered) - roundCurrency(dueAmount)))
      : roundCurrency(Math.max(0, storedChange)),
  };
}

function printStandardItemsAndTotals(printer, data, totals) {
  const charWidth = printer.config.width;
  const hideItemSku = shouldHideReceiptItemSku(data);
  // Items Header - Full width table
  const tableCols = getItemTableColumns(charWidth);
  printer.drawLine();
  printer.tableCustom([
    { text: "Sl", align: "LEFT", cols: tableCols.sl },
    { text: "Item", align: "LEFT", cols: tableCols.item },
    { text: "Qty", align: "RIGHT", cols: tableCols.qty },
    { text: "Rate", align: "RIGHT", cols: tableCols.rate },
    { text: "Amount", align: "RIGHT", cols: tableCols.amount }
  ]);
  printer.drawLine();

  // Items - Full width for each item
  data.items.forEach((item, index) => {
    const itemName = [
      hideItemSku ? null : item.itemSku,
      item.variantName,
      item.itemName
    ].filter(Boolean).join(' - ');
    const serialNum = `${index + 1}.`;

    // Calculate max characters that fit in the item column
    const itemColumnWidth = tableCols.item;

    // Wrap the item name to fit within the item column
    const wrappedLines = wrapText(itemName, itemColumnWidth);

    // Determine rate display: show "(inc.)" for bundle items with rate 0
    const rateDisplay = (item.isBundleExpanded && item.unitPrice === 0) 
        ? '(inc.)' 
        : CommaFormatted(CurrencyFormatted(item.unitPrice));

    const itemQuantity = Number(item.quantity) || 0;
    const itemRate = Number(item.unitPrice) || 0;
    const quantityDisplay = (item.quantity ?? 0).toString();
    const amountDisplay = CommaFormatted(CurrencyFormatted(itemRate * itemQuantity));

    // Print first line with serial number, item name, qty, rate, and amount
    printer.tableCustom([
      { text: serialNum, align: "LEFT", cols: tableCols.sl },
      { text: wrappedLines[0], align: "LEFT", cols: tableCols.item },
      { text: quantityDisplay, align: "RIGHT", cols: tableCols.qty },
      { text: rateDisplay, align: "RIGHT", cols: tableCols.rate },
      { text: amountDisplay, align: "RIGHT", cols: tableCols.amount }
    ]);

    // Print remaining lines (if any) with empty serial/qty/rate/amount columns
    for (let i = 1; i < wrappedLines.length; i++) {
      printer.tableCustom([
        { text: "", align: "LEFT", cols: tableCols.sl },
        { text: wrappedLines[i], align: "LEFT", cols: tableCols.item },
        { text: "", align: "RIGHT", cols: tableCols.qty },
        { text: "", align: "RIGHT", cols: tableCols.rate },
        { text: "", align: "RIGHT", cols: tableCols.amount }
      ]);
    }
  });

  // Summary Section - Manual spacing for full width
  printer.drawLine();
  printer.println(createTwoColumnLine(
    `Subtotal (${totals.totalQuantity})`,
    CommaFormatted(CurrencyFormatted(totals.subtotal)),
    charWidth
  ));

  // Charges - Manual spacing
  totals.charges.forEach(charge => {
    const inclusiveText = charge.applicationMethod === 'INCLUSIVE' ? ' (inc)' : '';
    printer.println(createTwoColumnLine(
      `${charge.chargeLabel}${inclusiveText}`,
      CommaFormatted(CurrencyFormatted(Math.abs(charge.calculatedValue))),
      charWidth
    ));
  });

  // Grand Total - Manual spacing
  printer.println(createTwoColumnLine(
    "TOTAL",
    `${CommaFormatted(CurrencyFormatted(totals.grandTotal))}`,
    charWidth
  ));

  // Present only on sales finalized through the cash tender step.
  const cashTendering = getSaleCashTendering(data);

  // Payments - Manual spacing for full width
  if (totals.payments.length > 0 || cashTendering) {

    printer.drawLine();

    totals.payments.forEach(payment => {
      // Display method with detail if exists (e.g., "Card - Visa")
      const displayMethod = payment.methodDetail
        ? `${payment.method} - ${payment.methodDetail}`
        : payment.method;

      printer.println(createTwoColumnLine(
        displayMethod,
        CommaFormatted(CurrencyFormatted(payment.amount)),
        charWidth
      ));

      if (payment.createdAt) {
        const paymentDate = `${formatDate(payment.createdAt)}, ${formatTime(payment.createdAt)}`;
        printer.println(`  ${paymentDate}, ${payment.user || 'Admin'}`);
      }

    });

    // Only separate the payment list from the totals when there is a list.
    if (totals.payments.length > 0) {
      printer.drawLine();
    }

    if (totals.totalPaid > 0) {
      printer.println(createTwoColumnLine(
        "PAID",
        `${CommaFormatted(CurrencyFormatted(totals.totalPaid))}`,
        charWidth
      ));
    }

    if (totals.balanceDue > 0) {
      printer.println(createTwoColumnLine(
        "DUE",
        `${CommaFormatted(CurrencyFormatted(totals.balanceDue))}`,
        charWidth
      ));
    }

    // Cash received / change back, matching the browser receipt.
    if (cashTendering) {
      printer.println(createTwoColumnLine(
        "CASH RECEIVED",
        `${CommaFormatted(CurrencyFormatted(cashTendering.tendered))}`,
        charWidth
      ));
      printer.println(createTwoColumnLine(
        "CHANGE",
        `${CommaFormatted(CurrencyFormatted(cashTendering.changeDue))}`,
        charWidth
      ));
    }

  }
}

async function buildThermalReceipt(printer, data, totals, gift = false) {
  // Get character width from printer config
  const charWidth = printer.config.width;

  // Make ALL text bold throughout the receipt
  printer.bold(true);

  // Header - Organization
  printer.alignCenter();
  printer.setTextQuadArea(); // Make it even bigger - 2x width and 2x height
  printer.bold(true); // Ensure bold is enabled for organization name

  // Logo (base64, data URI, or URL). Fall back to text name only if logo is absent or fails.
  let logoBuffer = null;
  if (data.logo) {
    try {
      logoBuffer = await validateAndConvertImage(data.logo);
    } catch (err) {
      console.error('Logo render failed, falling back to text header:', err);
    }
  }

  if (logoBuffer) {
    await printer.printImageBuffer(logoBuffer);
    printer.newLine();
    printer.newLine(); // add a full blank line after logo
  } else {
    printer.println(data.displayName || 'Organization');
  }

  printer.invert(false); // Reset invert
  printer.setTextNormal();
  printer.bold(true); // Re-enable bold after setTextNormal resets it
  printer.setTextSize(0, 0); // Set custom size (normal width, double height) for all receipt content

  // BIN & VAT
  if (data.location?.binNumber || data.binNumber) {
    printer.println(`BIN: ${data.location?.binNumber || data.binNumber}`);
    if (data.location?.vatFormNumber || data.vatFormNumber) {
      printer.println(`Mushak - ${data.location.vatFormNumber || data.vatFormNumber}`);
    }
  }

  // Address - wrap to avoid breaking words mid-line
  if (data.location?.address) {
    const addressLines = wrapText(data.location.address, charWidth);
    addressLines.forEach(line => printer.println(line));
  }

  // Contact
  if (data.location?.phone || data.location?.email) {
    if (data.location?.phone) {
      printer.print(data.location.phone);
      if (data.location?.email) {
        printer.print(', ');
      }
    }
    if (data.location?.email) {
      printer.print(data.location.email);
    }
    printer.newLine();
  }

  if (data.customDomain) {
    printer.println(data.customDomain);
  }

  // Switch to left-aligned for rest of receipt
  printer.alignLeft();
  printer.drawLine();

  // Invoice Info - Manual spacing for full width
  printer.println(createTwoColumnLine(
    `${(data.status !== 'Draft' && data.status !== 'Request') ? 'INVOICE' : 'QUOTATION'} ${data.invoiceNumber}`,
    formatDate(data.createdAt),
    charWidth
  ));
  printer.println(createTwoColumnLine(
    '',
    formatTime(data.createdAt),
    charWidth
  ));

  if (gift) {
    printer.println('Order as gift');
    if (data.scheduledDelivery) {
      wrapText('Scheduled Delivery: ' + data.scheduledDelivery, charWidth).forEach(line => printer.println(line));
    }
    if (data.helpline) printer.println('Helpline: ' + data.helpline);
  }

  // Customer
  const addr = [data.sendingAddress, data.shippingAddress, data.customer?.addresses?.[0]]
    .find(a => a && (a.addressLine || a.area?.label || a.city?.label || a.zipcode || a.country));
  if (data.customer || addr) {
    printer.drawLine();
    printer.println('CUSTOMER');

    if (data.customer?.name) printer.println(data.customer.name);
    if (data.customer?.phone) printer.println(`Phone: ${data.customer.phone}`);
    if (data.customer?.email) printer.println(`Email: ${data.customer.email}`);

    if (addr) {
      const addrParts = [
        addr?.addressLine,
        addr?.area?.label,
        addr?.city?.label,
        addr?.zipcode,
        addr?.country
      ].filter(Boolean).join(', ');

      if (addrParts) {
        printer.println(`Address: ${addrParts}`);
      }
    }
  }

  if (gift) {
    printer.drawLine();
    printer.println(createTwoColumnLine('Item', 'Qty', charWidth));
    printer.drawLine();
    data.items.forEach((item, index) => {
      const name = [item.itemSku, item.variantName, item.itemName].filter(Boolean).join(' - ');
      const quantity = String(item.quantity ?? 0);
      const lines = wrapText(`${index + 1}. ${name}`, charWidth - quantity.length - 1);
      printer.println(createTwoColumnLine(lines.shift() || '', quantity, charWidth));
      lines.forEach(line => printer.println(line));
    });
    printer.drawLine();
  } else {
    printStandardItemsAndTotals(printer, data, totals);
  }

  // Notes
  const visibleNotes = (data.notes || []).filter(n => n.visibleOnInvoice);
  if (visibleNotes.length > 0) {
    printer.newLine();
    printer.drawLine();
    printer.println('Notes:');

    visibleNotes.forEach(note => {
      printer.println(`- ${note.text}`);
      if (note.createdAt) {
        const noteDate = `${formatDate(note.createdAt)}, ${formatTime(note.createdAt)}`;
        printer.println(`  ${noteDate}, ${note.author?.name || 'System'}`);
      }
    });
  }

  // Terms & Conditions (HTML from React Quill)
  if (data.termsAndConditions) {
    const termsLines = htmlToReceiptLines(data.termsAndConditions, charWidth);
    const hasVisibleTerms = termsLines.some(line => line && line.trim().length > 0);

    if (hasVisibleTerms) {
      printer.newLine();
      printer.drawLine();
      printer.bold(true);
      printer.println('Terms & Conditions');
      // Body should be normal weight
      printer.bold(false);

      termsLines.forEach(line => printer.println(line));

      // Restore bold for the rest of the receipt
      printer.bold(true);
    }
  }

  // Footer
  printer.newLine();
  printer.alignCenter();
  printer.setTextNormal(); // Reset to normal size before footer
  printer.setTypeFontB();  // Switch to smaller font
  printer.println('Powered by ProSystem');
  printer.setTypeFontA();  // Reset to normal font

  // Reset bold before cutting paper
  printer.bold(false);

  // Cut paper
  printer.cut();
}


/**
 * Calculate optimal character width for thermal printer based on paper width
 * Uses real-world thermal printer specifications
 *
 * @param {number} widthMM - Paper width in millimeters
 * @returns {number} - Recommended character count per line
 */
function getOptimalCharacterWidth(widthMM) {
  if (widthMM >= 76 && widthMM <= 80) return 44; // Test value
  // Standard thermal printer paper widths and their character counts
  // Based on Font A (12x24) at 203 DPI with 3mm margins
  const standardWidths = {
    58: 32,   // 58mm paper - Common for mobile printers
    76: 42,   // 76mm paper - Less common
    80: 48,   // 80mm paper - Most common for receipts
    82: 48,   // 82mm paper
    110: 64,  // 110mm paper - Wider receipts
  };

  // Find closest standard width
  const widths = Object.keys(standardWidths).map(Number);
  const closest = widths.reduce((prev, curr) => {
    return Math.abs(curr - widthMM) < Math.abs(prev - widthMM) ? curr : prev;
  });

  // If within 2mm of standard, use standard value
  if (Math.abs(closest - widthMM) <= 2) {
    return standardWidths[closest];
  }

  // Otherwise calculate dynamically
  // Formula: (printableWidthMM / 10) * 5.9 chars/cm for 203 DPI Font A
  const printableWidthMM = widthMM - 6; // 3mm margins on each side
  const printableWidthCM = printableWidthMM / 10;
  const charsPerCM = 5.9; // Standard for Font A at 203 DPI
  const calculatedChars = Math.floor(printableWidthCM * charsPerCM);

  // Return constrained value (thermal printers typically support 32-64 chars)
  return Math.max(32, Math.min(64, calculatedChars));
}

/**
 * Pad string to the right with spaces
 */
function padRight(str, length) {
  str = str.toString();
  if (str.length >= length) return str.substring(0, length);
  return str + ' '.repeat(length - str.length);
}

/**
 * Pad string to the left with spaces
 */
function padLeft(str, length) {
  str = str.toString();
  if (str.length >= length) return str.substring(0, length);
  return ' '.repeat(length - str.length) + str;
}

/**
 * Create a two-column layout with exact character positioning
 */
function createTwoColumnLine(leftText, rightText, totalWidth) {
  const leftStr = leftText.toString();
  const rightStr = rightText.toString();

  // Calculate spacing
  const spaceNeeded = totalWidth - leftStr.length - rightStr.length;

  if (spaceNeeded < 1) {
    // Truncate left text if too long
    const truncatedLeft = leftStr.substring(0, totalWidth - rightStr.length - 1);
    return truncatedLeft + ' ' + rightStr;
  }

  return leftStr + ' '.repeat(spaceNeeded) + rightStr;
}

/**
 * Build deterministic integer column widths for item table rows.
 * Ensures all columns always sum to charWidth to avoid tableCustom rounding drift.
 */
function getItemTableColumns(charWidth) {
  const targetWidth = Math.max(1, Math.floor(charWidth));
  const minimums = {
    sl: 2,
    item: 10,
    qty: 3,
    rate: 6,
    amount: 7
  };
  const ratios = {
    sl: 0.07,
    item: 0.45,
    qty: 0.12,
    rate: 0.16,
    amount: 0.20
  };

  const cols = {
    sl: Math.floor(targetWidth * ratios.sl),
    item: Math.floor(targetWidth * ratios.item),
    qty: Math.floor(targetWidth * ratios.qty),
    rate: Math.floor(targetWidth * ratios.rate),
    amount: Math.floor(targetWidth * ratios.amount)
  };

  // Enforce per-column minimums first.
  cols.sl = Math.max(cols.sl, minimums.sl);
  cols.item = Math.max(cols.item, minimums.item);
  cols.qty = Math.max(cols.qty, minimums.qty);
  cols.rate = Math.max(cols.rate, minimums.rate);
  cols.amount = Math.max(cols.amount, minimums.amount);

  // If we exceed line width, shrink less-critical columns first.
  const shrinkOrder = ['amount', 'rate', 'qty', 'sl'];
  let total = cols.sl + cols.item + cols.qty + cols.rate + cols.amount;
  if (total > targetWidth) {
    let overflow = total - targetWidth;
    shrinkOrder.forEach((key) => {
      if (overflow <= 0) return;
      const reducible = cols[key] - minimums[key];
      if (reducible <= 0) return;
      const reduceBy = Math.min(reducible, overflow);
      cols[key] -= reduceBy;
      overflow -= reduceBy;
    });

    if (overflow > 0) {
      const reducibleItem = cols.item - minimums.item;
      const reduceBy = Math.min(reducibleItem, overflow);
      cols.item -= reduceBy;
      overflow -= reduceBy;
    }
  }

  // Assign remaining slack to the item column.
  total = cols.sl + cols.item + cols.qty + cols.rate + cols.amount;
  if (total < targetWidth) {
    cols.item += targetWidth - total;
  }

  return cols;
}

/**
 * Wrap text to fit within a specific character width
 */
function wrapText(text, maxWidth) {
  if (text.length <= maxWidth) {
    return [text];
  }

  const lines = [];
  let remaining = text;

  while (remaining.length > 0) {
    if (remaining.length <= maxWidth) {
      lines.push(remaining);
      break;
    }

    // Try to break at a space before maxWidth
    let breakPoint = maxWidth;
    const lastSpace = remaining.substring(0, maxWidth).lastIndexOf(' ');

    if (lastSpace > 0) {
      breakPoint = lastSpace;
    }

    lines.push(remaining.substring(0, breakPoint).trim());
    remaining = remaining.substring(breakPoint).trim();
  }

  return lines;
}

/**
 * Convert basic HTML (React Quill output) into wrapped receipt lines
 * Supports paragraphs, line breaks, and bullet lists.
 */
function htmlToReceiptLines(html, maxWidth) {
  if (!html) return [];

  let text = html;

  // Normalize common block/line elements to newlines
  text = text.replace(/<\s*br\s*\/?>/gi, '\n');
  text = text.replace(/<\s*\/p\s*>/gi, '\n\n');
  text = text.replace(/<\s*p[^>]*>/gi, '');
  text = text.replace(/<\s*li[^>]*>/gi, '- ');
  text = text.replace(/<\s*\/li\s*>/gi, '\n');
  text = text.replace(/<\s*(ul|ol)[^>]*>/gi, '');
  text = text.replace(/<\s*\/(ul|ol)\s*>/gi, '\n');

  // Decode a few common entities
  text = text.replace(/&nbsp;/gi, ' ');
  text = text.replace(/&amp;/gi, '&');
  text = text.replace(/&lt;/gi, '<');
  text = text.replace(/&gt;/gi, '>');
  text = text.replace(/&#39;/gi, "'");
  text = text.replace(/&quot;/gi, '"');

  // Strip remaining tags
  text = text.replace(/<[^>]+>/g, '');

  // Clean whitespace
  text = text.replace(/\r\n/g, '\n');
  text = text.replace(/\n{3,}/g, '\n\n');
  text = text.trim();

  const lines = [];
  text.split('\n').forEach(block => {
    const trimmed = block.trim();
    if (trimmed.length === 0) {
      lines.push(''); // preserve intentional blank line
    } else {
      lines.push(...wrapText(trimmed, maxWidth));
    }
  });

  return lines;
}

let wss;
let globalWebContents;
let httpServer;
let apiStartupAttempts = 0;
const MAX_STARTUP_ATTEMPTS = 3;

/**
 * Check if a port is available
 * @param {number} port - Port number to check
 * @returns {Promise<boolean>} - True if port is available
 */
async function isPortAvailable(port) {
  return new Promise((resolve) => {
    const testServer = net.createServer();

    testServer.once('error', (err) => {
      if (err.code === 'EADDRINUSE') {
        resolve(false);
      } else {
        resolve(true);
      }
    });

    testServer.once('listening', () => {
      testServer.close();
      resolve(true);
    });

    testServer.listen(port, '127.0.0.1');
  });
}

/**
 * Attempt to gracefully terminate old process using the port
 * @param {number} port - Port number that's in use
 */
async function attemptGracefulShutdown(port) {
  return new Promise((resolve) => {
    try {
      // Try to send a shutdown signal to the existing instance via HTTP
      const http = require('http');
      const options = {
        hostname: '127.0.0.1',
        port: port,
        path: '/shutdown',
        method: 'POST',
        timeout: 2000
      };

      const req = http.request(options, (res) => {
        console.log(`Graceful shutdown signal sent to old instance on port ${port}`);
        // Wait a bit for the old instance to shut down
        setTimeout(() => resolve(true), 2000);
      });

      req.on('error', () => {
        // If we can't reach the old instance, it might be stuck
        resolve(false);
      });

      req.on('timeout', () => {
        req.destroy();
        resolve(false);
      });

      req.end();
    } catch (error) {
      resolve(false);
    }
  });
}

/**
 * Kill processes using specific ports (Windows-specific)
 * @param {number} port - Port number to free up
 */
async function killProcessOnPort(port) {
  return new Promise((resolve) => {
    if (process.platform !== 'win32') {
      resolve(false);
      return;
    }

    const { exec } = require('child_process');

    // Find the PID using the port - use word boundary to match exact port
    exec(`netstat -ano | findstr ":${port} "`, (error, stdout) => {
      if (error || !stdout) {
        resolve(false);
        return;
      }

      // Extract PID from netstat output
      const lines = stdout.trim().split('\n');
      const pids = new Set();

      lines.forEach(line => {
        // More precise check: ensure we're matching the exact port number
        // Look for patterns like ":21321 " (with space after) to avoid matching :213210
        const portPattern = new RegExp(`:${port}\\s`);
        if (portPattern.test(line)) {
          const parts = line.trim().split(/\s+/);
          const pid = parts[parts.length - 1];
          if (pid && !isNaN(pid) && pid !== '0') {
            pids.add(pid);
          }
        }
      });

      if (pids.size === 0) {
        resolve(false);
        return;
      }

      // Kill all PIDs found
      let killCount = 0;
      pids.forEach(pid => {
        exec(`taskkill /F /PID ${pid}`, (killError) => {
          killCount++;
          if (killCount === pids.size) {
            console.log(`Forcefully terminated ${pids.size} process(es) on port ${port}`);
            // Wait a bit for the OS to release the port
            setTimeout(() => resolve(true), 1500);
          }
        });
      });
    });
  });
}

/**
 * Ensure ports are available, attempting recovery if needed
 * @param {number[]} ports - Array of ports to check and free
 * @returns {Promise<boolean>} - True if all ports are now available
 */
async function ensurePortsAvailable(ports) {
  for (const port of ports) {
    const available = await isPortAvailable(port);

    if (!available) {
      console.log(`Port ${port} is in use. Attempting graceful shutdown...`);

      // Step 1: Try graceful shutdown
      const graceful = await attemptGracefulShutdown(port);

      if (graceful) {
        const nowAvailable = await isPortAvailable(port);
        if (nowAvailable) {
          console.log(`Port ${port} freed via graceful shutdown`);
          continue;
        }
      }

      // Step 2: Force kill the process
      console.log(`Graceful shutdown failed. Force killing process on port ${port}...`);
      await killProcessOnPort(port);

      // Step 3: Final check
      const finalCheck = await isPortAvailable(port);
      if (!finalCheck) {
        console.error(`Failed to free port ${port} after all attempts`);
        return false;
      }
    }
  }

  return true;
}

async function startApi(webContents) {
  globalWebContents = webContents;

  try {
    // Ensure both ports are available before starting
    console.log('Checking port availability...');
    const portsAvailable = await ensurePortsAvailable([21321, 21322]);

    if (!portsAvailable) {
      apiStartupAttempts++;
      if (apiStartupAttempts < MAX_STARTUP_ATTEMPTS) {
        console.log(`Retrying API startup (attempt ${apiStartupAttempts + 1}/${MAX_STARTUP_ATTEMPTS})...`);
        setTimeout(() => startApi(webContents), 3000);
        return;
      } else {
        console.error('Failed to start API after multiple attempts. Ports remain occupied.');
        // Send error notification to main process
        if (globalWebContents) {
          globalWebContents.send('api-startup-failed', {
            error: 'Ports 21321 and 21322 are occupied and cannot be freed'
          });
        }
        return;
      }
    }

    console.log('Ports available. Starting API services...');

    const api = express();

    // Add Private Network Access header for Chrome's Private Network Access security
    // MUST be set BEFORE CORS middleware to work properly
    // Allows access from all origins (public HTTPS sites can access localhost)
    api.use((_req, res, next) => {
      res.setHeader('Access-Control-Allow-Private-Network', 'true');
      next();
    });

    // Enable CORS for all origins with full OPTIONS support
    api.use(cors({
      origin: '*',
      methods: ['GET', 'POST', 'OPTIONS'],
      allowedHeaders: ['Content-Type', 'Authorization'],
      credentials: false,
      preflightContinue: false,
      optionsSuccessStatus: 204
    }));

    api.use(bodyParser.json({ limit: '1mb' }));

    // Add graceful shutdown endpoint
    api.post('/shutdown', (_req, res) => {
      console.log('Received shutdown request from new instance');
      res.sendStatus(200);

      // Gracefully shut down after responding
      setTimeout(() => {
        console.log('Shutting down gracefully...');

        // Clear heartbeat interval if it exists
        if (typeof heartbeatInterval !== 'undefined' && heartbeatInterval) {
          clearInterval(heartbeatInterval);
        }

        if (wss) {
          wss.close();
        }
        if (httpServer) {
          httpServer.close(() => {
            console.log('HTTP server closed');
            process.exit(0);
          });
        } else {
          process.exit(0);
        }
      }, 500);
    });

    wss = new WebSocket.Server({ port: 21322 });

  // Track heartbeat interval to prevent memory leak
  let heartbeatInterval = null;

  wss.on('connection', async socket => {
    console.log('🔌 WebSocket client connected.');
    socket.isAlive = true;

    socket.on('pong', () => { socket.isAlive = true; });
    socket.on('close', () => console.log('❌ WebSocket client disconnected'));

    try {
      const rawPrinters = await globalWebContents.getPrintersAsync();
      const printers = formatPrinterList(rawPrinters);
      socket.send(JSON.stringify({ type: 'printer-status', printers }));
    } catch (e) {
      socket.send(JSON.stringify({ type: 'printer-status', printers: [] }));
    }
  });

  // Clear any existing interval before creating new one
  if (heartbeatInterval) {
    clearInterval(heartbeatInterval);
  }

  heartbeatInterval = setInterval(() => {
    if (wss && wss.clients) {
      wss.clients.forEach(ws => {
        if (!ws.isAlive) return ws.terminate();
        ws.isAlive = false;
        ws.ping();
      });
    }
  }, 30000);

  // Clean up interval when WebSocket server closes
  wss.on('close', () => {
    if (heartbeatInterval) {
      clearInterval(heartbeatInterval);
      heartbeatInterval = null;
    }
  });

  api.get('/list-printers', async (_req, res) => {
    try {
      const rawPrinters = await webContents.getPrintersAsync();
      const printers = formatPrinterList(rawPrinters);
      res.json(printers);
    } catch (e) {
      res.status(500).json({ error: 'Failed to list printers' });
    }
  });

  api.post('/print', async (req, res) => {
    let win = null;
    let jobKey = null;
    let callbackCalled = false;

    try {
      const { printer, html, widthMM, heightMM } = req.body;

      // Validate printer is available
      if (!printer || !printer.name) {
        return res.status(400).json({
          error: 'Invalid printer configuration',
          message: 'Printer information is missing or invalid'
        });
      }

      // Create a unique key for this print job (for logging purposes)
      jobKey = `${printer.name}-${Date.now()}`;
      console.log(`Starting print job: ${jobKey}`);

      // Detect if this is a PDF/virtual printer (shows save dialog)
      const pdfPrinterNames = [
        'Microsoft Print to PDF',
        'Microsoft XPS Document Writer',
        'Adobe PDF',
        'CutePDF Writer',
        'PDFCreator',
        'Foxit Reader PDF Printer',
        'Bullzip PDF Printer',
        'OneNote',
        'Fax'
      ];
      const isPdfPrinter = pdfPrinterNames.some(name =>
        printer.name.toLowerCase().includes(name.toLowerCase())
      );

      // PDF printers need longer timeout (user needs to choose save location)
      // Physical printers get 30 seconds, PDF printers get 5 minutes
      const timeoutDuration = isPdfPrinter ? 300000 : 30000;
      const timeoutMessage = isPdfPrinter
        ? 'Print operation timed out after 5 minutes (PDF printer dialog)'
        : 'Print operation timed out after 30 seconds';

      console.log(`Printer type: ${isPdfPrinter ? 'PDF/Virtual' : 'Physical'}, timeout: ${timeoutDuration/1000}s`);

      win = new BrowserWindow({ show: false });

      await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html));

      // Wrap the print callback in a Promise for better error handling
      await new Promise((resolve, reject) => {
        const timeout = setTimeout(() => {
          if (!callbackCalled) {
            callbackCalled = true;
            reject(new Error(timeoutMessage));
          }
        }, timeoutDuration);

        win.webContents.print(
          {
            silent: true,
            deviceName: printer.name,
            margins: { marginType: 'none' },
            pageSize: {
              width: Math.round(widthMM * 1000),
              height: Math.round(heightMM * 1000)
            }
          },
          (success, failure) => {
            // Prevent multiple callback invocations
            if (callbackCalled) {
              console.warn('Print callback called multiple times, ignoring');
              return;
            }
            callbackCalled = true;
            clearTimeout(timeout);

            if (!success) {
              // Log the actual failure message to understand what's happening
              console.log('Print not successful. Success:', success, 'Failure:', failure);

              // Treat all print failures as "success" to avoid error toasts
              // The user will see the result in the system print dialog
              // Common scenarios: user cancelled, printer offline, etc.
              console.log('Print operation completed (may have been cancelled by user)');
              resolve();
            } else {
              console.log('✔️ job queued');
              resolve();
            }
          }
        );
      });

      res.sendStatus(204);

    } catch (e) {
      console.error('Print API error:', e);

      // Return a user-friendly error message
      const errorMessage = e.message || 'Unknown print error occurred';
      res.status(500).json({
        error: 'Print operation failed',
        message: errorMessage,
        details: 'Please check if the printer is available and connected'
      });
    } finally {
      // Always clean up resources
      if (win && !win.isDestroyed()) {
        try {
          win.destroy();
        } catch (destroyError) {
          console.error('Error destroying window:', destroyError);
        }
      }

      if (jobKey) {
        console.log(`Finished print job: ${jobKey}`);
      }
    }
  });


  /**
 * Thermal receipt printing endpoint using ESC/POS commands
 *
 * Architecture:
 * 1. Generate ESC/POS commands using node-thermal-printer
 * 2. Get buffer without executing
 * 3. Development: Send to TCP emulator (ZplEscPrinter on port 8100)
 * 4. Production: Use printer.printDirect with RAW type to send to Windows printer name
 */
  api.post(['/print-thermal', '/print-thermal-gift'], async (req, res) => {
    let jobKey = null;
    let printerInfo = null;

    try {
      // Extract printerInfo at a higher scope so it's accessible in finally block
      printerInfo = req.body.printer;
      const { data, totals, widthMM } = req.body;

      // Validate required fields
      const gift = req.path === '/print-thermal-gift';
      if (!printerInfo || !data || !Array.isArray(data.items) || (!gift && !totals) || !widthMM) {
        return res.status(400).json({
          error: 'Missing required fields: printer, data, totals, widthMM'
        });
      }

      // Create a unique key for this print job (for logging purposes)
      jobKey = `${printerInfo.name}-${Date.now()}`;

      // Calculate optimal character width
      const charWidth = getOptimalCharacterWidth(widthMM);
      console.log(`Thermal print request for printer: ${printerInfo.name}`);
      console.log(`Paper: ${widthMM}mm → ${charWidth} characters per line`);

      const isDevelopment = process.env.NODE_ENV === 'development';

      // Step 1: Generate ESC/POS commands using node-thermal-printer
      // We use a dummy TCP interface - we just want to build the command buffer
      const thermalPrinter = new ThermalPrinter({
        type: PrinterTypes.EPSON, // Compatible with ESC/POS printers (Epson, Rongta, etc.)
        interface: 'tcp://localhost',  // Dummy interface - won't be used
        width: charWidth, // Optimal character count based on paper width
        characterSet: 'PC437_USA',
        removeSpecialCharacters: false,
        lineCharacter: '-',
      });

      // Build the receipt (generates ESC/POS commands in buffer)
      await buildThermalReceipt(thermalPrinter, data, totals, gift);

      // Step 2: Get the buffer WITHOUT executing (don't send to network yet)
      const buffer = await thermalPrinter.getBuffer();

      // Step 3: Send buffer to printer based on environment
      if (isDevelopment) {
        // Development: Send to TCP emulator (ZplEscPrinter on port 8100)
        console.log('Development mode: Sending to TCP emulator at 127.0.0.1:8100');

        await new Promise((resolve, reject) => {
          const timeout = setTimeout(() => {
            reject(new Error('TCP connection timed out after 10 seconds'));
          }, 10000);

          try {
            const socket = net.connect(8100, '127.0.0.1');

            socket.on('connect', () => {
              clearTimeout(timeout);
              try {
                socket.write(buffer);
                socket.end();
                console.log('✔️ Thermal receipt sent to emulator successfully');
              } catch (writeError) {
                reject(new Error(`Failed to write to emulator: ${writeError.message}`));
              }
            });

            socket.on('error', (err) => {
              clearTimeout(timeout);
              console.error('TCP connection error:', err);
              socket.destroy();
              reject(new Error(`Failed to connect to emulator: ${err.message}`));
            });

            socket.on('close', () => {
              clearTimeout(timeout);
              resolve();
            });
          } catch (err) {
            // Clear timeout if net.connect throws synchronously
            clearTimeout(timeout);
            reject(new Error(`Failed to create TCP connection: ${err.message}`));
          }
        });
      } else {
        // Production: Use printer.printDirect with RAW type
        console.log(`Production mode: Sending to printer "${printerInfo.name}" using RAW print`);

        await new Promise((resolve, reject) => {
          const timeout = setTimeout(() => {
            reject(new Error('Print operation timed out after 30 seconds'));
          }, 30000);

          try {
            printer.printDirect({
              data: buffer,
              printer: printerInfo.name,  // Windows printer name!
              type: 'RAW',  // This is the key - sends raw ESC/POS bytes
              success: (jobID) => {
                clearTimeout(timeout);
                console.log(`✔️ Thermal receipt sent to printer successfully. Job ID: ${jobID}`);
                resolve(jobID);
              },
              error: (err) => {
                clearTimeout(timeout);
                console.error('Thermal print error:', err);
                reject(new Error(`Print failed: ${err}`));
              }
            });
          } catch (err) {
            clearTimeout(timeout);
            console.error('printDirect threw exception:', err);
            reject(new Error(`Failed to initialize print: ${err.message}`));
          }
        });
      }

      return res.sendStatus(204);

    } catch (error) {
      console.error('Thermal print error:', error);

      // Return a user-friendly error message
      const errorMessage = error.message || 'Unknown thermal print error occurred';
      return res.status(500).json({
        error: 'Thermal print operation failed',
        message: errorMessage,
        details: 'Please check if the printer is available, connected, and supports thermal printing'
      });
    } finally {
      if (jobKey) {
        console.log(`Finished thermal print job: ${jobKey}`);
      }
    }
  });

  httpServer = api.listen(21321, '127.0.0.1', () => {
    console.log('▶ Print agent API at http://127.0.0.1:21321');
    console.log('✓ All services started successfully');
    apiStartupAttempts = 0; // Reset on success
  });

  httpServer.on('error', (err) => {
    console.error('HTTP server error:', err);
    if (err.code === 'EADDRINUSE') {
      console.log('Port 21321 still in use despite checks. Retrying...');
      apiStartupAttempts++;
      if (apiStartupAttempts < MAX_STARTUP_ATTEMPTS) {
        setTimeout(() => startApi(webContents), 3000);
      }
    }
  });

  } catch (error) {
    console.error('Failed to start API:', error);
    apiStartupAttempts++;
    if (apiStartupAttempts < MAX_STARTUP_ATTEMPTS) {
      console.log(`Retrying API startup (attempt ${apiStartupAttempts + 1}/${MAX_STARTUP_ATTEMPTS})...`);
      setTimeout(() => startApi(webContents), 3000);
    } else {
      console.error('Failed to start API after multiple attempts.');
      if (globalWebContents) {
        globalWebContents.send('api-startup-failed', {
          error: error.message || 'Unknown startup error'
        });
      }
    }
  }
}

function broadcastPrinterStatus(printerList) {
  if (!wss) return;
  const payload = JSON.stringify({ type: 'printer-status', printers: printerList });
  wss.clients.forEach(client => {
    if (client.readyState === WebSocket.OPEN) {
      try {
        client.send(payload);
      } catch (e) { }
    }
  });
}

function formatPrinterList(rawPrinters) {
  const mmRegex = /([\d.]+)x([\d.]+)mm/i;

  // List of known PDF/virtual printers
  const pdfPrinters = [
    'Microsoft Print to PDF',
    'Microsoft XPS Document Writer',
    'Adobe PDF',
    'CutePDF Writer',
    'PDFCreator',
    'Foxit Reader PDF Printer',
    'Bullzip PDF Printer',
    'OneNote',
    'Fax'
  ];

  return rawPrinters.map(p => {
    const media = p.options?.media || p.options?.['media-default'] || '';
    const match = mmRegex.exec(media);
    const widthMM = match ? parseFloat(match[1]) : undefined;
    const heightMM = match ? parseFloat(match[2]) : undefined;

    // Determine printer type
    const isPdfPrinter = pdfPrinters.some(pdfPrinter =>
      (p.displayName || p.name).toLowerCase().includes(pdfPrinter.toLowerCase())
    );

    return {
      id: p.name,
      name: p.displayName || p.name,
      isDefault: p.isDefault,
      widthMM,
      heightMM,
      dpi: Number(p.options?.ppi || 203),
      type: isPdfPrinter ? 'pdf' : 'physical',
      supportsThermal: !isPdfPrinter  // PDF printers don't support raw thermal commands
    };
  });
}

module.exports = { buildThermalReceipt, startApi, broadcastPrinterStatus, formatPrinterList };
