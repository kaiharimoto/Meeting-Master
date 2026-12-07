// Paste from the HR database: rows copied out of a spreadsheet or the leave
// system, in whatever column order it hands over. Ported from the owner's
// vacation tracker (v2), whose parser already knew the database's layout
// ("approved date, length, start date") and the usual spreadsheet noise.
// Kept as it was, apart from the module wrapper: it is the part that worked.

const Parser = (() => {

  const MONTHS = {
    jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5,
    jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11
  };
  const DAY_MS = 86400000;

  const ROLES = [
    { v: "ignore",     label: "— Ignore —" },
    { v: "name",       label: "Name" },
    { v: "position",   label: "Position" },
    { v: "department", label: "Department" },
    { v: "approved",   label: "Date approved" },
    { v: "start",      label: "Start date" },
    { v: "end",        label: "End date" },
    { v: "range",      label: "Date range" },
    { v: "days",       label: "Length (days)" },
    { v: "weeks",      label: "Length (weeks)" }
  ];

  /* ---------- cleaning ----------
     Databases and spreadsheets love invisible characters. A paste
     that "isn't recognised at all" is very often non-breaking
     spaces or a BOM rather than a genuinely new layout. */
  function scrub(s) {
    return String(s)
      .replace(/\u00A0/g, " ")                     // non-breaking space
      .replace(/[\u200B-\u200D\uFEFF\u2060]/g, "")   // zero-width + BOM
      .replace(/[\u2010-\u2015]/g, "-")           // en / em / figure dashes
      .replace(/[\u2018\u2019]/g, "'")
      .replace(/[\u201C\u201D]/g, '"')
      .replace(/\s+/g, " ")
      .trim();
  }

  /* ---------- delimiter + splitting ---------- */
  function detectDelimiter(text) {
    const lines = text.split(/\r\n|\r|\n/).filter(l => l.trim());
    if (!lines.length) return { kind: "tab", label: "—" };
    const tabbed = lines.filter(l => l.indexOf("\t") >= 0).length;
    if (tabbed >= Math.max(1, lines.length * 0.5)) return { kind: "tab", label: "Tab-separated" };
    const commas = lines.filter(l => (l.match(/,/g) || []).length >= 2).length;
    const spaced = lines.filter(l => /\S {2,}\S/.test(l)).length;
    if (spaced >= Math.max(1, lines.length * 0.5)) return { kind: "spaces", label: "Aligned columns" };
    if (commas >= Math.max(1, lines.length * 0.5)) return { kind: "comma", label: "Comma-separated" };
    return { kind: "tab", label: "Single column" };
  }

  function splitLine(line, kind) {
    if (kind === "tab")    return line.split("\t");
    if (kind === "spaces") return line.split(/ {2,}|\t/);
    /* minimal quote-aware CSV */
    const out = [];
    let cur = "", q = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (q) {
        if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++; }
        else if (ch === '"') q = false;
        else cur += ch;
      } else if (ch === '"') q = true;
      else if (ch === ",") { out.push(cur); cur = ""; }
      else cur += ch;
    }
    out.push(cur);
    return out;
  }

  function toRows(text, kind) {
    const rows = text.split(/\r\n|\r|\n/)
      .map(l => l.replace(/\u00A0/g, " "))
      .filter(l => l.trim().length)
      .map(l => splitLine(l, kind).map(scrub));
    /* drop columns that are empty in every row */
    const width = rows.reduce((m, r) => Math.max(m, r.length), 0);
    const keep = [];
    for (let c = 0; c < width; c++) if (rows.some(r => (r[c] || "").length)) keep.push(c);
    return rows.map(r => keep.map(c => r[c] || ""));
  }

  /* ---------- cell classification ---------- */
  function classify(raw) {
    const s = scrub(raw);
    if (!s) return { type: "EMPTY" };

    let m;
    /* ISO: 2026-08-13 */
    if ((m = s.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/)))
      return { type: "FULLDATE", y: +m[1], mo: +m[2] - 1, d: +m[3] };

    /* US: 8/13/2026, 08-13-26, 8.13.2026 */
    if ((m = s.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})$/))) {
      let y = +m[3]; if (y < 100) y += y < 70 ? 2000 : 1900;
      return { type: "FULLDATE", y: y, mo: +m[1] - 1, d: +m[2] };
    }

    /* Aug. 13, 2026 / August 13 2026 */
    if ((m = s.match(/^([A-Za-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})$/))) {
      const mo = MONTHS[m[1].slice(0, 3).toLowerCase()];
      if (mo !== undefined) return { type: "FULLDATE", y: +m[3], mo: mo, d: +m[2] };
    }

    /* 13 Aug 2026 */
    if ((m = s.match(/^(\d{1,2})\s+([A-Za-z]{3,9})\.?,?\s+(\d{4})$/))) {
      const mo = MONTHS[m[2].slice(0, 3).toLowerCase()];
      if (mo !== undefined) return { type: "FULLDATE", y: +m[3], mo: mo, d: +m[1] };
    }

    /* Aug. 28 / August 28 / Aug 28th  -- year missing, inferred later */
    if ((m = s.match(/^([A-Za-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?$/))) {
      const mo = MONTHS[m[1].slice(0, 3).toLowerCase()];
      if (mo !== undefined && +m[2] >= 1 && +m[2] <= 31)
        return { type: "MONTHDAY", mo: mo, d: +m[2] };
    }

    /* 28 Aug */
    if ((m = s.match(/^(\d{1,2})\s+([A-Za-z]{3,9})\.?$/))) {
      const mo = MONTHS[m[2].slice(0, 3).toLowerCase()];
      if (mo !== undefined) return { type: "MONTHDAY", mo: mo, d: +m[1] };
    }

    /* 8/28 -- year missing */
    if ((m = s.match(/^(\d{1,2})\/(\d{1,2})$/)) && +m[1] <= 12 && +m[2] <= 31)
      return { type: "MONTHDAY", mo: +m[1] - 1, d: +m[2] };

    /* a range in one cell: "Aug. 28 - Sep. 3", "8/28/26 to 9/3/26" */
    const parts = s.split(/\s*(?:-|\u2013|\u2014|\bto\b|\bthru\b|\bthrough\b|\buntil\b)\s*/i)
                   .filter(function (p) { return p.length; });
    if (parts.length === 2) {
      const a = classify(parts[0]), b = classify(parts[1]);
      const dateish = x => x.type === "FULLDATE" || x.type === "MONTHDAY";
      if (dateish(a) && dateish(b)) return { type: "RANGE", a: a, b: b };
    }

    /* 5, "5 days", "5d" */
    if ((m = s.match(/^(\d{1,3})\s*(?:d|days?|wks?|weeks?)?$/i)))
      return { type: "INT", n: +m[1], unit: /w/i.test(s) ? "weeks" : "days" };

    return { type: "TEXT", s: s };
  }

  /* ---------- date resolution ---------- */
  const mk = (y, mo, d) => new Date(y, mo, d);
  const iso = dt => dt.getFullYear() + "-" +
    String(dt.getMonth() + 1).padStart(2, "0") + "-" +
    String(dt.getDate()).padStart(2, "0");

  /* A month/day with no year is anchored to a reference date. A vacation
     is approved before it is taken, so a date that lands far in the past
     relative to its anchor belongs to next year. */
  function resolve(cell, anchor) {
    if (!cell) return null;
    if (cell.type === "FULLDATE") return mk(cell.y, cell.mo, cell.d);
    if (cell.type === "MONTHDAY") {
      const base = anchor || new Date();
      let dt = mk(base.getFullYear(), cell.mo, cell.d);
      const delta = (dt - base) / DAY_MS;
      if (delta < -45) dt = mk(base.getFullYear() + 1, cell.mo, cell.d);
      else if (delta > 320) dt = mk(base.getFullYear() - 1, cell.mo, cell.d);
      return dt;
    }
    return null;
  }

  /* ---------- header detection ---------- */
  const HEADER_HINTS = [
    ["approved",   /approv|request|submit|filed|notice.*date|date.*filed/i],
    ["weeks",      /\bwks?\b|week/i],
    ["days",       /\bdays?\b|duration|length|# ?of|qty|count|hours/i],
    ["range",      /range|period|dates\b/i],
    ["end",        /\bend|return|thru|through|last ?day|back\b/i],
    ["start",      /start|begin|\bfrom\b|depart|first ?day|leave|vacation|pto|off\b/i],
    ["name",       /name|employee|staff|associate|person|member/i],
    ["position",   /position|title|role|\bjob\b|credential|licen/i],
    ["department", /dept|department|unit|division|facility|location|site|team|cost ?cent/i]
  ];

  function looksLikeHeader(row) {
    const nonEmpty = row.filter(c => c);
    if (nonEmpty.length < 2) return false;
    const anyDate = nonEmpty.some(c => {
      const t = classify(c).type;
      return t === "FULLDATE" || t === "MONTHDAY" || t === "RANGE";
    });
    if (anyDate) return false;
    let hits = 0;
    nonEmpty.forEach(c => { if (HEADER_HINTS.some(h => h[1].test(c))) hits++; });
    return hits >= 2;
  }

  function rolesFromHeader(row) {
    const roles = row.map(() => "ignore");
    const used = new Set();
    row.forEach((cell, i) => {
      for (const [role, re] of HEADER_HINTS) {
        if (used.has(role)) continue;
        if (re.test(cell)) { roles[i] = role; used.add(role); break; }
      }
    });
    return roles;
  }

  /* ---------- automatic role assignment ---------- */
  function detectRoles(rows) {
    const width = rows.reduce((m, r) => Math.max(m, r.length), 0);
    const profile = [];

    for (let c = 0; c < width; c++) {
      const counts = { FULLDATE: 0, MONTHDAY: 0, RANGE: 0, INT: 0, TEXT: 0, EMPTY: 0 };
      let spacey = 0, filled = 0, intOk = 0;
      rows.forEach(r => {
        const k = classify(r[c] || "");
        counts[k.type]++;
        if (k.type !== "EMPTY") filled++;
        if (k.type === "TEXT" && /\S\s\S/.test(k.s) && /[a-z]/.test(k.s)) spacey++;
        if (k.type === "INT" && k.n >= 1 && k.n <= 365) intOk++;
      });
      /* A column with nothing in it must not win a date slot by default,
         so an all-empty column is typed EMPTY and excluded downstream. */
      let major = "EMPTY", best = 0;
      ["FULLDATE", "MONTHDAY", "RANGE", "INT", "TEXT"].forEach(k => {
        if (counts[k] > best) { best = counts[k]; major = k; }
      });
      profile.push({ c: c, major: major, counts: counts, nameScore: filled ? spacey / filled : 0, intOk: intOk });
    }

    const roles = new Array(width).fill("ignore");
    const dateCols = profile.filter(p => p.major === "FULLDATE" || p.major === "MONTHDAY");
    const rangeCol = profile.find(p => p.major === "RANGE");
    const intCols  = profile.filter(p => p.major === "INT" && p.intOk > 0);
    const textCols = profile.filter(p => p.major === "TEXT");

    let needDuration = true;

    if (rangeCol) {
      roles[rangeCol.c] = "range";
      needDuration = false;
      if (dateCols.length >= 1) roles[dateCols[0].c] = "approved";
    } else if (dateCols.length >= 3) {
      roles[dateCols[0].c] = "approved";
      roles[dateCols[1].c] = "start";
      roles[dateCols[2].c] = "end";
      needDuration = false;
    } else if (dateCols.length === 2) {
      if (intCols.length) {
        /* the current database layout: approved date, length, start date */
        roles[dateCols[0].c] = "approved";
        roles[dateCols[1].c] = "start";
      } else {
        roles[dateCols[0].c] = "start";
        roles[dateCols[1].c] = "end";
        needDuration = false;
      }
    } else if (dateCols.length === 1) {
      roles[dateCols[0].c] = "start";
    }

    if (needDuration && intCols.length) {
      const col = intCols[0];
      let unit = "days";
      for (const r of rows) {
        const k = classify(r[col.c] || "");
        if (k.type === "INT") { unit = k.unit; break; }
      }
      roles[col.c] = unit;
    }

    /* the text column that most often holds "Firstname Lastname" is the name */
    if (textCols.length) {
      let nameCol = textCols[0];
      textCols.forEach(p => { if (p.nameScore > nameCol.nameScore) nameCol = p; });
      roles[nameCol.c] = "name";
      const rest = textCols.filter(p => p.c !== nameCol.c);
      if (rest[0]) roles[rest[0].c] = "position";
      if (rest[1]) roles[rest[1].c] = "department";
    }

    return roles;
  }

  /* ---------- analyse: text in, everything the UI needs out ---------- */
  function analyse(text, today) {
    const delim = detectDelimiter(text || "");
    let rows = toRows(text || "", delim.kind);
    let header = null;

    if (rows.length && looksLikeHeader(rows[0])) {
      header = rows[0];
      rows = rows.slice(1);
    }

    const width = rows.reduce((m, r) => Math.max(m, r.length), 0);
    let roles;
    if (header) {
      roles = rolesFromHeader(header);
      const auto = detectRoles(rows);
      /* fill any column the header did not name */
      for (let i = 0; i < roles.length; i++) {
        if (roles[i] === "ignore" && auto[i] && !roles.includes(auto[i])) roles[i] = auto[i];
      }
      roles.length = width;
      for (let i = 0; i < width; i++) if (!roles[i]) roles[i] = "ignore";
    } else {
      roles = detectRoles(rows);
    }

    return { delim: delim, header: header, rows: rows, width: width, roles: roles, today: today };
  }

  /* ---------- build entries from rows + a role map ---------- */
  function build(rows, roles, today) {
    const idx = role => roles.indexOf(role);
    const out = [];

    rows.forEach((cells, n) => {
      const cell = role => {
        const i = idx(role);
        return i >= 0 ? scrub(cells[i] || "") : "";
      };
      const rec = {
        line: n + 1,
        raw: cells,
        ok: false,
        why: "",
        name: cell("name"),
        position: cell("position"),
        department: cell("department"),
        approved: null,
        start: null,
        end: null,
        days: 0
      };

      const approved = resolve(classify(cell("approved")), today);
      rec.approved = approved;

      const anchor = approved || today;
      const rangeCell = classify(cell("range"));

      let start = null, end = null;
      if (rangeCell.type === "RANGE") {
        start = resolve(rangeCell.a, anchor);
        end = resolve(rangeCell.b, start || anchor);
      } else {
        start = resolve(classify(cell("start")), anchor);
        const endCls = classify(cell("end"));
        if (endCls.type !== "EMPTY") end = resolve(endCls, start || anchor);
      }

      if (!start) {
        rec.why = rec.name ? "No start date found" : "No usable data";
        out.push(rec);
        return;
      }

      if (!end) {
        const dCls = classify(cell("days"));
        const wCls = classify(cell("weeks"));
        let span = 1;
        if (wCls.type === "INT") span = wCls.n * 7;
        else if (dCls.type === "INT") span = dCls.n;
        if (span < 1) span = 1;
        /* an N-day vacation starting on day X ends on day X+N-1:
           1 day off means start === end. */
        end = new Date(start.getTime() + (span - 1) * DAY_MS);
      }

      if (end < start) end = mk(end.getFullYear() + 1, end.getMonth(), end.getDate());

      rec.start = start;
      rec.end = end;
      rec.days = Math.round((end - start) / DAY_MS) + 1;

      if (!rec.name) { rec.why = "No name found"; out.push(rec); return; }
      if (rec.days > 400) { rec.why = "Span over 400 days — check mapping"; out.push(rec); return; }

      rec.ok = true;
      out.push(rec);
    });

    return out;
  }

  function toEntry(rec, seed) {
    return {
      id: seed,
      name: rec.name,
      position: rec.position || "",
      department: rec.department || "",
      dateApproved: rec.approved ? iso(rec.approved) : iso(rec.start),
      dates: { start: iso(rec.start), end: iso(rec.end) },
      minimized: false
    };
  }

  return { ROLES: ROLES, analyse: analyse, build: build, toEntry: toEntry, iso: iso, classify: classify };
})();

export const ROLES = Parser.ROLES;
export const analyse = Parser.analyse;
export const build = Parser.build;
export const toEntry = Parser.toEntry;
export const classify = Parser.classify;
