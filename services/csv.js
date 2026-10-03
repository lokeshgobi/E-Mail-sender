const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * Parses one CSV line respecting double-quoted fields that may contain commas.
 */
function parseLine(line) {
  const fields = [];
  let current = "";
  let inQuotes = false;

  for (let i = 0; i < line.length; i++) {
    const char = line[i];

    if (inQuotes) {
      if (char === '"') {
        if (line[i + 1] === '"') {
          current += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        current += char;
      }
    } else if (char === '"') {
      inQuotes = true;
    } else if (char === ",") {
      fields.push(current.trim());
      current = "";
    } else {
      current += char;
    }
  }
  fields.push(current.trim());
  return fields;
}

/**
 * Parses a CSV buffer/string of `name,email` rows into recipient objects.
 * Automatically detects and skips a header row.
 * Returns { recipients, invalidCount }.
 */
function parseRecipientsCSV(rawText) {
  const text = rawText.replace(/^\uFEFF/, ""); // strip BOM if present
  const lines = text
    .split(/\r\n|\n|\r/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);

  if (lines.length === 0) {
    return { recipients: [], invalidCount: 0 };
  }

  const firstLower = lines[0].toLowerCase();
  const hasHeader = firstLower.includes("name") && firstLower.includes("email");
  const dataLines = hasHeader ? lines.slice(1) : lines;

  let invalidCount = 0;

  const recipients = dataLines.map((line, idx) => {
    const fields = parseLine(line);
    const name = (fields[0] || "").trim();
    const email = (fields[1] || "").trim();
    const valid = EMAIL_RE.test(email);
    if (!valid) invalidCount++;

    return {
      id: idx + 1,
      name: name || "(no name)",
      email,
      valid,
    };
  });

  return { recipients, invalidCount };
}

module.exports = { parseRecipientsCSV, EMAIL_RE };
