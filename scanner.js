/**
 * Smart PDF Form & Blank Field Scanner
 * Multi-stage detector:
 *  1. Interactive AcroForm widget annotations (Tx, Ch, Btn)
 *  2. Text-layer blank patterns (____, ...., ----, [ ], ( ), checkboxes)
 *  3. Text-layer label prompts (trailing ":" or "Fait à / le" with empty space)
 *  4. Visual canvas analysis (horizontal fill-in lines, empty boxes, drawn checkboxes)
 *
 * Canonical field coordinate system:
 *  Visual page coordinates (top-left origin, PDF points at scale = 1, after CropBox & rotation).
 */

(function (global) {
  'use strict';

  const SENSITIVITY_CONFIG = {
    low: {
      minUnderlinePt: 55,
      minLabelGapPt: 60,
      detectEmptyBoxes: false,
      detectUnpromptedColons: false,
      boxMinW: 60,
      boxMinH: 14,
      boxMaxH: 75,
      darkThreshold: 170,
    },
    normal: {
      minUnderlinePt: 38,
      minLabelGapPt: 42,
      detectEmptyBoxes: true,
      detectUnpromptedColons: true,
      boxMinW: 48,
      boxMinH: 12,
      boxMaxH: 90,
      darkThreshold: 192,
    },
    high: {
      minUnderlinePt: 26,
      minLabelGapPt: 28,
      detectEmptyBoxes: true,
      detectUnpromptedColons: true,
      boxMinW: 36,
      boxMinH: 10,
      boxMaxH: 120,
      darkThreshold: 210,
    },
  };

  // Keywords commonly found in French / Moroccan insurance & administrative forms
  const FORM_LABEL_RE =
    /(nom|pr[ée]nom|raison\s+sociale|soci[ée]t[ée]|assur[ée]|souscripteur|b[ée]n[ée]ficiaire|conducteur|propri[ée]taire|tiers|d[ée]l[ée]gataire|d[ée]l[ée]gant|cin|c\.?i\.?n\.?|ice|rc|if|patente|cnss|passeport|n[°º]|num[ée]ro|ref|r[ée]f[ée]rence|dossier|police|contrat|avenant|sinistre|attestation|quittance|facture|devis|bon|date|heure|lieu|fait\s+[àa]|ville|pays|adresse|rue|quartier|bp|code\s+postal|t[ée]l|gsm|portable|fax|email|e-?mail|courriel|immatricul|matricule|marque|mod[èe]le|type|puissance|ch[âa]ssis|vin|carburant|ann[ée]e|kilom[ée]trage|v[ée]hicule|garage|r[ée]parateur|expert|cabinet|compagnie|assurance|agence|interm[ée]diaire|courtier|banque|rib|iban|swift|bic|compte|titulaire|montant|somme|total|net|ttc|ht|tva|franchise|v[ée]tust[ée]|indemnit[ée]|capital|prime|valeur|ch[èe]que|virement|esp[èe]ces|motif|objet|cause|circonstances|nature|d[ée]tail|observation|remarque|commentaire|signature|cachet|lu\s+et\s+approuv[ée]|bon\s+pour|du|au|le|par|pour|de|n[ée]\s*\(?e?\)?\s*le|profession|qualit[ée]|titre|fonction|lien)/i;

  const IGNORED_HEADING_RE =
    /^(delegation|délégation|attestation|declaration|déclaration|conditions|dispositions|articles?|chapitre|section|annexe|page\s+\d|important|attention|nb\s*:|nota|avertissement|règlement|reglement)\b/i;

  function uid(prefix = 'f') {
    return `${prefix}_${Math.random().toString(36).slice(2, 9)}_${Date.now().toString(36).slice(-4)}`;
  }

  function cleanLabel(str) {
    if (!str) return '';
    return str
      .replace(/[_\.…·•\-–—]{3,}/g, ' ')
      .replace(/[\u2610\u25A1\u25A2\u274F\u2751\u25AB\u25AA]/g, ' ')
      .replace(/\s+/g, ' ')
      .replace(/[:;\|\[\]\(\)]+\s*$/g, '')
      .replace(/^\s*[:;\|\-\u2022\*]+\s*/g, '')
      .trim()
      .slice(0, 72);
  }

  function prettifyFieldName(name) {
    if (!name) return 'Champ';
    return name
      .replace(/\[.*?\]/g, '')
      .replace(/[._\-]+/g, ' ')
      .replace(/([a-z])([A-Z])/g, '$1 $2')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function inferFieldType(label, w, h) {
    const l = (label || '').toLowerCase();
    if (/signature|cachet|paraphe/i.test(l) && h >= 26) return 'signature';
    if (/e-?mail|courriel/i.test(l)) return 'email';
    if (/t[ée]l|gsm|portable|fax|phone/i.test(l)) return 'phone';
    if (/\bdate\b|\ble\s*$|\bdu\s*$|\bau\s*$|n[ée]\s*le|expire/i.test(l) && w < 220) return 'date';
    if (/montant|somme|total|ttc|\bht\b|tva|franchise|indemnit[ée]|prix|valeur|prime|dh|mad/i.test(l)) return 'amount';
    if (/adresse|observation|remarque|commentaire|d[ée]tail|circonstances|motif|description/i.test(l) && (h >= 28 || w >= 240)) {
      return h >= 28 ? 'textarea' : 'text';
    }
    if (h >= 34 && w >= 120) return 'textarea';
    return 'text';
  }

  function inferPlaceholder(type, label) {
    const l = (label || '').toLowerCase();
    if (type === 'date') return 'JJ/MM/AAAA';
    if (type === 'email') return 'exemple@domaine.ma';
    if (type === 'phone') return '+212 6XX XXX XXX';
    if (type === 'amount') return '0,00 DH';
    if (type === 'signature') return 'Cliquez pour signer';
    if (/rib|iban/i.test(l)) return '24 chiffres...';
    if (/\bcin\b/i.test(l)) return 'Ex: AB123456';
    if (/immat|matricule/i.test(l)) return 'Ex: 12345-A-1';
    return '';
  }

  function computeIdealFontSize(h, type) {
    if (type === 'checkbox') return 11;
    if (type === 'textarea') return Math.max(8.5, Math.min(11, h * 0.28));
    if (h <= 11) return 8;
    if (h <= 14) return 9.5;
    if (h <= 18) return 10.5;
    if (h <= 24) return 11.5;
    return 12;
  }

  function rectsOverlapArea(a, b) {
    const x1 = Math.max(a.x, b.x);
    const y1 = Math.max(a.y, b.y);
    const x2 = Math.min(a.x + a.w, b.x + b.w);
    const y2 = Math.min(a.y + a.h, b.y + b.h);
    if (x2 <= x1 || y2 <= y1) return 0;
    return (x2 - x1) * (y2 - y1);
  }

  function overlapRatio(a, b) {
    const inter = rectsOverlapArea(a, b);
    if (inter <= 0) return 0;
    const minArea = Math.min(a.w * a.h, b.w * b.h);
    return minArea > 0 ? inter / minArea : 0;
  }

  /**
   * Transform a PDF.js text item into visual page bbox (top-left origin, pt).
   */
  function textItemToVisualBox(item, viewport) {
    if (!item.str) return null;
    const tx = pdfjsLib.Util.transform(viewport.transform, item.transform);
    const fontHeight = Math.max(4, Math.hypot(tx[2], tx[3]) || Math.abs(item.height) || 10);
    const x = tx[4];
    const baselineY = tx[5];
    // Width in viewport space (item.width is in unscaled PDF user units)
    const width = Math.max(0, (item.width || 0) * viewport.scale);
    const y = baselineY - fontHeight * 0.85;
    const h = fontHeight * 1.15;
    return {
      str: item.str,
      x,
      y,
      w: width,
      h,
      baselineY,
      fontSize: fontHeight,
      fontName: item.fontName || '',
      hasEOL: !!item.hasEOL,
    };
  }

  /**
   * Group text boxes into visual horizontal lines sorted left-to-right.
   */
  function groupIntoLines(boxes) {
    const valid = boxes.filter((b) => b && b.str.length > 0 && (b.w > 0 || b.str.trim().length > 0));
    valid.sort((a, b) => a.baselineY - b.baselineY || a.x - b.x);

    const lines = [];
    for (const box of valid) {
      let target = null;
      for (let i = lines.length - 1; i >= Math.max(0, lines.length - 6); i--) {
        const line = lines[i];
        const tol = Math.max(3.5, Math.min(line.avgFont, box.fontSize) * 0.45);
        if (Math.abs(line.baselineY - box.baselineY) <= tol) {
          target = line;
          break;
        }
      }
      if (!target) {
        target = {
          baselineY: box.baselineY,
          avgFont: box.fontSize,
          y: box.y,
          bottom: box.y + box.h,
          items: [box],
        };
        lines.push(target);
      } else {
        target.items.push(box);
        const n = target.items.length;
        target.baselineY = (target.baselineY * (n - 1) + box.baselineY) / n;
        target.avgFont = (target.avgFont * (n - 1) + box.fontSize) / n;
        target.y = Math.min(target.y, box.y);
        target.bottom = Math.max(target.bottom, box.y + box.h);
      }
    }

    for (const line of lines) {
      line.items.sort((a, b) => a.x - b.x);
      // Merge adjacent non-blank chars cleanly into segments for text analysis
      line.text = line.items.map((i) => i.str).join(' ').replace(/\s+/g, ' ').trim();
      line.minX = line.items[0].x;
      line.maxX = Math.max(...line.items.map((i) => i.x + i.w));
    }

    lines.sort((a, b) => a.baselineY - b.baselineY);
    return lines;
  }

  /**
   * Find the best contextual label for a box (x, y, w, h) from extracted text lines.
   */
  function findNearbyLabel(rect, lines, preferSide = 'left') {
    const cx = rect.x + rect.w / 2;
    const cy = rect.y + rect.h / 2;

    let bestLeft = null;
    let bestLeftDist = Infinity;

    let bestRight = null;
    let bestRightDist = Infinity;

    let bestAbove = null;
    let bestAboveDist = Infinity;

    let bestBelow = null;
    let bestBelowDist = Infinity;

    for (const line of lines) {
      // Group consecutive non-blank tokens on the line into phrases separated by large gaps
      const phrases = splitLineIntoPhrases(line.items);
      for (const p of phrases) {
        const txt = cleanLabel(p.text);
        if (!txt || txt.length < 2) continue;
        // Skip pure punctuation or single-char noise
        if (!/[a-zA-Z0-9À-ÿ]/.test(txt)) continue;

        const pCy = p.y + p.h / 2;
        const pCx = p.x + p.w / 2;
        const vOverlap = Math.abs(pCy - cy) <= Math.max(10, Math.max(rect.h, p.h) * 0.72);

        // Left of rect on same row
        if (vOverlap && p.x + p.w <= rect.x + 14) {
          const dist = Math.max(0, rect.x - (p.x + p.w));
          if (dist < 190 && dist < bestLeftDist) {
            bestLeftDist = dist;
            bestLeft = txt;
          }
        }

        // Right of rect (mostly for checkboxes)
        if (vOverlap && p.x >= rect.x + rect.w - 6) {
          const dist = Math.max(0, p.x - (rect.x + rect.w));
          if (dist < 160 && dist < bestRightDist) {
            bestRightDist = dist;
            bestRight = txt;
          }
        }

        // Immediately above rect
        const hOverlap = p.x < rect.x + rect.w + 18 && p.x + p.w > rect.x - 18;
        const gapAbove = rect.y - (p.y + p.h);
        if (hOverlap && gapAbove >= -4 && gapAbove <= 26) {
          const horizPen = Math.abs(p.x - rect.x) * 0.25 + Math.abs(pCx - cx) * 0.1;
          const score = Math.max(0, gapAbove) + horizPen;
          if (score < bestAboveDist) {
            bestAboveDist = score;
            bestAbove = txt;
          }
        }

        // Immediately below rect (like signature/label captions under lines)
        const gapBelow = p.y - (rect.y + rect.h);
        if (hOverlap && gapBelow >= -2 && gapBelow <= 16) {
          const score = Math.max(0, gapBelow) + Math.abs(pCx - cx) * 0.15;
          if (score < bestBelowDist) {
            bestBelowDist = score;
            bestBelow = txt;
          }
        }
      }
    }

    if (preferSide === 'right') {
      return bestRight || bestLeft || bestAbove || bestBelow || '';
    }
    if (preferSide === 'above') {
      return bestAbove || bestLeft || bestBelow || bestRight || '';
    }
    // Default: prefer close left label, else close above label, else below caption
    if (bestLeft && bestLeftDist <= 130) return bestLeft;
    if (bestAbove && bestAboveDist <= 34) return bestAbove;
    if (bestLeft) return bestLeft;
    if (bestBelow && bestBelowDist <= 18) return bestBelow;
    return '';
  }

  function splitLineIntoPhrases(items) {
    const phrases = [];
    for (const it of items) {
      const s = it.str.replace(/[_\.…·•\-–—]{3,}/g, ' ').trim();
      if (!s) continue;
      const last = phrases[phrases.length - 1];
      const gap = last ? it.x - (last.x + last.w) : Infinity;
      const maxGap = Math.max(10, it.fontSize * 1.15);
      // Also split after a colon + blank or if previous item itself was blank underscores
      const prevWasBlank = last && /[_\.…·\-]{3,}/.test(last.raw);
      if (last && gap <= maxGap && !prevWasBlank && gap >= -6) {
        last.text += (gap > 2.2 ? ' ' : '') + s;
        last.raw += it.str;
        last.w = Math.max(last.x + last.w, it.x + it.w) - last.x;
        last.y = Math.min(last.y, it.y);
        last.h = Math.max(last.h, it.h);
      } else {
        phrases.push({
          text: s,
          raw: it.str,
          x: it.x,
          y: it.y,
          w: it.w,
          h: it.h,
        });
      }
    }
    return phrases;
  }

  /**
   * 1. Detect interactive AcroForm fields from PDF.js annotations.
   */
  async function detectAcroFormFields(page, viewport, pageNum, lines) {
    const annotations = await page.getAnnotations({ intent: 'display' });
    const fields = [];
    for (const ann of annotations) {
      if (ann.subtype !== 'Widget') continue;
      if (!ann.rect || ann.rect.length !== 4) continue;
      const vRect = viewport.convertToViewportRectangle(ann.rect);
      const x = Math.min(vRect[0], vRect[2]);
      const y = Math.min(vRect[1], vRect[3]);
      const w = Math.abs(vRect[2] - vRect[0]);
      const h = Math.abs(vRect[3] - vRect[1]);
      if (w < 6 || h < 6) continue;

      const ft = ann.fieldType;
      if (ft === 'Sig') {
        fields.push({
          id: uid('sig'),
          page: pageNum,
          x,
          y,
          w,
          h,
          label: cleanLabel(ann.alternativeText || prettifyFieldName(ann.fieldName) || findNearbyLabel({ x, y, w, h }, lines, 'above')) || 'Signature',
          type: 'signature',
          value: '',
          checked: false,
          source: 'acroform',
          acroName: ann.fieldName || '',
          readOnly: !!ann.readOnly,
          bold: true,
          fontSize: 11,
          placeholder: 'Cliquez pour signer',
          options: null,
        });
        continue;
      }

      if (ft === 'Btn') {
        const isCheck = !ann.pushButton;
        if (!isCheck) continue;
        const nearby = findNearbyLabel({ x, y, w, h }, lines, 'right');
        const label = cleanLabel(ann.alternativeText || nearby || prettifyFieldName(ann.fieldName)) || 'Case à cocher';
        const isChecked =
          ann.fieldValue &&
          ann.fieldValue !== 'Off' &&
          ann.fieldValue !== 'false' &&
          ann.fieldValue !== false;
        fields.push({
          id: uid('chk'),
          page: pageNum,
          x,
          y,
          w,
          h,
          label,
          type: 'checkbox',
          value: '',
          checked: !!isChecked,
          source: 'acroform',
          acroName: ann.fieldName || '',
          isRadio: !!ann.radioButton,
          exportValue: ann.exportValue || ann.buttonValue || 'Yes',
          readOnly: !!ann.readOnly,
          bold: true,
          fontSize: Math.max(9, Math.min(13, h * 0.8)),
          placeholder: '',
          options: null,
        });
        continue;
      }

      if (ft === 'Tx' || ft === 'Ch') {
        const nearby = findNearbyLabel({ x, y, w, h }, lines, 'left');
        const rawLabel =
          ann.alternativeText ||
          (ann.fieldName && !/^field\d*$|^text\d*$|^txt\d*$|^champ\d*$/i.test(ann.fieldName)
            ? prettifyFieldName(ann.fieldName)
            : '') ||
          nearby ||
          prettifyFieldName(ann.fieldName) ||
          'Champ';
        const label = cleanLabel(rawLabel) || 'Champ';
        const isMulti = !!ann.multiLine || h >= 36;
        const type = isMulti ? 'textarea' : inferFieldType(label, w, h);
        const options =
          ft === 'Ch' && Array.isArray(ann.options)
            ? ann.options.map((o) => (typeof o === 'string' ? o : o.displayValue || o.exportValue || '')).filter(Boolean)
            : null;
        fields.push({
          id: uid('af'),
          page: pageNum,
          x,
          y,
          w,
          h,
          label,
          type,
          value: typeof ann.fieldValue === 'string' ? ann.fieldValue : '',
          checked: false,
          source: 'acroform',
          acroName: ann.fieldName || '',
          readOnly: !!ann.readOnly,
          multiLine: isMulti,
          maxLen: ann.maxLen || 0,
          bold: true,
          fontSize: computeIdealFontSize(h, type),
          placeholder: inferPlaceholder(type, label),
          options,
        });
      }
    }
    return fields;
  }

  /**
   * 2 & 3. Detect explicit blank runs (____, ...., ----, [ ], ☐) and colon prompts in text layer.
   */
  function detectTextLayerFields(lines, pageWidth, pageNum, cfg) {
    const fields = [];
    const marginRight = pageWidth - 28;

    // Regex matching fill-in blank sequences inside a text item
    const BLANK_RUN_RE = /(_{3,}|\.{4,}|…{2,}|·{4,}|-{5,}|\[\s{2,}\]|\(\s{2,}\)|\[\s?\]|\(\s?\))/g;
    const CHECKBOX_GLYPH_RE = /([\u2610\u25A1\u25A2\u274F\u2751])/g;

    for (const line of lines) {
      // Build full line with exact char-to-item position estimation
      for (let idx = 0; idx < line.items.length; idx++) {
        const it = line.items[idx];
        const s = it.str;
        const len = Math.max(1, s.length);
        const charW = it.w > 0 ? it.w / len : it.fontSize * 0.5;

        // A. Empty checkbox unicode glyphs
        let cm;
        CHECKBOX_GLYPH_RE.lastIndex = 0;
        while ((cm = CHECKBOX_GLYPH_RE.exec(s)) !== null) {
          const cx = it.x + cm.index * charW;
          const size = Math.max(9, Math.min(15, it.fontSize * 1.05));
          const cy = it.baselineY - size * 0.85;
          const rightText = s.slice(cm.index + 1).trim() || (line.items[idx + 1] ? line.items[idx + 1].str.trim() : '');
          const label = cleanLabel(rightText) || findNearbyLabel({ x: cx, y: cy, w: size, h: size }, lines, 'right') || 'Option';
          fields.push({
            id: uid('chk'),
            page: pageNum,
            x: cx,
            y: cy,
            w: size,
            h: size,
            label,
            type: 'checkbox',
            value: '',
            checked: false,
            source: 'pattern',
            bold: true,
            fontSize: size,
            placeholder: '',
          });
        }

        // B. Blank runs (____, ...., ----, [ ], ( ))
        let bm;
        BLANK_RUN_RE.lastIndex = 0;
        while ((bm = BLANK_RUN_RE.exec(s)) !== null) {
          const token = bm[0];
          const isMiniCheck = token === '[]' || token === '[ ]' || token === '()' || token === '( )';
          const bx = it.x + bm.index * charW;
          const bw = Math.max(isMiniCheck ? 11 : 28, token.length * charW);

          if (isMiniCheck) {
            const size = Math.max(10, Math.min(14, it.fontSize * 1.05));
            const by = it.baselineY - size * 0.85;
            const after = s.slice(bm.index + token.length).trim() || (line.items[idx + 1] ? line.items[idx + 1].str.trim() : '');
            const label = cleanLabel(after) || findNearbyLabel({ x: bx, y: by, w: size, h: size }, lines, 'right') || 'Option';
            fields.push({
              id: uid('chk'),
              page: pageNum,
              x: bx,
              y: by,
              w: size,
              h: size,
              label,
              type: 'checkbox',
              value: '',
              checked: false,
              source: 'pattern',
              bold: true,
              fontSize: size,
              placeholder: '',
            });
            continue;
          }

          // Ignore huge decorative horizontal dividers made of underscores/dashes across entire page
          const prefixOnItem = s.slice(0, bm.index).trim();
          const hasLabelBefore = prefixOnItem.length >= 2 || idx > 0;
          if (bw > pageWidth * 0.78 && !hasLabelBefore) continue;
          // Ignore single dash-line header separators
          if (/^-{5,}$/.test(token) && !hasLabelBefore) continue;

          // Build clean label from text right before this blank on the same line
          let label = '';
          if (prefixOnItem.length >= 2 && /[a-zA-Z0-9À-ÿ]/.test(prefixOnItem)) {
            // Take the last clause after any previous blank run
            const parts = prefixOnItem.split(/[_\.…·]{3,}/);
            label = cleanLabel(parts[parts.length - 1]);
          }
          if (!label) {
            label = findNearbyLabel({ x: bx, y: it.y, w: bw, h: it.h }, lines, 'left');
          }
          const h = Math.max(13, it.fontSize * 1.32);
          const by = it.baselineY - h + 2.5;
          const type = inferFieldType(label, bw, h);
          fields.push({
            id: uid('pat'),
            page: pageNum,
            x: bx + 1,
            y: by,
            w: Math.max(26, bw - 2),
            h,
            label: label || 'Champ à remplir',
            type,
            value: '',
            checked: false,
            source: 'pattern',
            bold: true,
            fontSize: computeIdealFontSize(h, type),
            placeholder: inferPlaceholder(type, label),
          });
        }
      }

      // C. Merge adjacent label items ending with ":" followed by empty space
      const phrases = splitLineIntoPhrases(line.items);
      for (let pIdx = 0; pIdx < phrases.length; pIdx++) {
        const p = phrases[pIdx];
        const rawText = p.text.trim();
        if (!rawText) continue;

        // Check special case: "Fait à       le       " (even without colon!)
        if (/\bfait\s+[àa]$/i.test(rawText) || /\b(?:le|du|au|n[°º])\s*$/i.test(rawText)) {
          const next = phrases[pIdx + 1];
          const availEnd = next ? next.x - 8 : marginRight;
          const startX = p.x + p.w + 6;
          const gapW = availEnd - startX;
          if (gapW >= Math.max(40, cfg.minLabelGapPt)) {
            const label = cleanLabel(rawText);
            const h = Math.max(13, p.h * 1.15);
            const type = inferFieldType(label, gapW, h);
            fields.push({
              id: uid('lbl'),
              page: pageNum,
              x: startX,
              y: line.baselineY - h + 3,
              w: Math.min(gapW, label.toLowerCase() === 'le' ? 130 : 210),
              h,
              label,
              type,
              value: '',
              checked: false,
              source: 'label',
              bold: true,
              fontSize: computeIdealFontSize(h, type),
              placeholder: inferPlaceholder(type, label),
            });
          }
          continue;
        }

        // Standard label ending with ":"
        if (!/:\s*$/.test(rawText)) continue;
        // Skip time strings like "10:" or URLs "https:"
        if (/(?:https?|ftp|\d{1,2}):$/i.test(rawText)) continue;
        const label = cleanLabel(rawText);
        if (label.length < 2 || label.length > 68) continue;
        // Skip if label itself contains lots of sentence words (> 7 words)
        if (label.split(/\s+/).length > 7) continue;

        const isKnownFormLabel = FORM_LABEL_RE.test(label);
        if (!isKnownFormLabel && IGNORED_HEADING_RE.test(label)) continue;
        if (!isKnownFormLabel && !cfg.detectUnpromptedColons) continue;

        // Check empty space to the right on the same line
        const next = phrases[pIdx + 1];
        const startX = p.x + p.w + 6;
        const availEnd = next ? next.x - 10 : marginRight;
        const gapW = availEnd - startX;

        if (gapW < cfg.minLabelGapPt) continue;

        // Heuristic: If it's NOT a known form keyword AND there is NO next item on the line AND the text is ALL CAPS,
        // it's probably a section header like "DOCUMENTS A FOURNIR :" — check if next line is indented content.
        const isAllCaps = label === label.toUpperCase() && /[A-Z]{3,}/.test(label);
        if (!isKnownFormLabel && !next && isAllCaps) continue;

        // If followed by nothing on the right and is a header-like line ending in ":" followed directly by bullets
        const lineIdx = lines.indexOf(line);
        const nextLine = lineIdx >= 0 ? lines[lineIdx + 1] : null;
        if (!isKnownFormLabel && nextLine && nextLine.y - line.bottom < 16 && /^[•\-\d\*]/.test(nextLine.text)) {
          continue;
        }

        const w = next ? Math.min(gapW, Math.max(40, gapW)) : Math.min(gapW, Math.max(120, Math.min(260, gapW)));
        const h = Math.max(13, p.h * 1.15);
        const type = inferFieldType(label, w, h);
        fields.push({
          id: uid('lbl'),
          page: pageNum,
          x: startX,
          y: line.baselineY - h + 3,
          w,
          h,
          label,
          type,
          value: '',
          checked: false,
          source: 'label',
          bold: true,
          fontSize: computeIdealFontSize(h, type),
          placeholder: inferPlaceholder(type, label),
        });
      }
    }

    return fields;
  }

  /**
   * 4. Visual Canvas Analysis:
   *  Detects horizontal fill-in underlines, empty rectangular form boxes / table cells,
   *  and small square checkboxes drawn with vector graphics or scanned images.
   */
  async function detectVisualFields(page, viewport, textBoxes, pageNum, cfg) {
    const scale = 1.5;
    const vScaled = page.getViewport({ scale });
    const W = Math.floor(vScaled.width);
    const H = Math.floor(vScaled.height);
    if (W < 50 || H < 50) return { fields: [], lines: [] };

    const canvas = document.createElement('canvas');
    canvas.width = W;
    canvas.height = H;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, W, H);
    await page.render({ canvasContext: ctx, viewport: vScaled }).promise;

    const imgData = ctx.getImageData(0, 0, W, H).data;
    // Build binary dark pixel mask (1 = dark ink/line, 0 = light background)
    const dark = new Uint8Array(W * H);
    const thresh = cfg.darkThreshold;
    for (let i = 0, p = 0; i < W * H; i++, p += 4) {
      const lum = (imgData[p] * 299 + imgData[p + 1] * 587 + imgData[p + 2] * 114) / 1000;
      if (lum < thresh) dark[i] = 1;
    }

    // Build a text mask (pixels covered by extracted PDF text items)
    const textMask = new Uint8Array(W * H);
    for (const tb of textBoxes) {
      if (!tb || !tb.str || !tb.str.trim()) continue;
      // Don't mask underscores/dots so underlines drawn as chars aren't hidden from checks if needed
      if (/^[_\.…·\-]+$/.test(tb.str.trim())) continue;
      const x0 = Math.max(0, Math.floor((tb.x - 1) * scale));
      const y0 = Math.max(0, Math.floor((tb.y - 1) * scale));
      const x1 = Math.min(W - 1, Math.ceil((tb.x + tb.w + 1) * scale));
      const y1 = Math.min(H - 1, Math.ceil((tb.y + tb.h + 1) * scale));
      for (let y = y0; y <= y1; y++) {
        const row = y * W;
        for (let x = x0; x <= x1; x++) textMask[row + x] = 1;
      }
    }

    const lines = groupIntoLines(textBoxes);
    const fields = [];

    // Helper: check ink density inside a pixel rect
    function pixelDensity(x0, y0, x1, y1, mask = dark) {
      const cx0 = Math.max(0, Math.floor(x0));
      const cy0 = Math.max(0, Math.floor(y0));
      const cx1 = Math.min(W - 1, Math.floor(x1));
      const cy1 = Math.min(H - 1, Math.floor(y1));
      if (cx1 <= cx0 || cy1 <= cy0) return 1;
      let count = 0;
      const total = (cx1 - cx0 + 1) * (cy1 - cy0 + 1);
      for (let y = cy0; y <= cy1; y++) {
        const row = y * W;
        for (let x = cx0; x <= cx1; x++) count += mask[row + x];
      }
      return count / total;
    }

    // ---- 4A. Horizontal line extraction ----
    const minLinePx = Math.floor(cfg.minUnderlinePt * scale);
    const hSegments = [];
    for (let y = 8; y < H - 8; y++) {
      const row = y * W;
      let runStart = -1;
      let gap = 0;
      for (let x = 0; x < W; x++) {
        const isDark = dark[row + x] === 1;
        if (isDark) {
          if (runStart < 0) runStart = x;
          gap = 0;
        } else {
          if (runStart >= 0) {
            gap++;
            if (gap > 2) {
              const runEnd = x - gap;
              if (runEnd - runStart >= minLinePx) {
                hSegments.push({ y, x0: runStart, x1: runEnd });
              }
              runStart = -1;
              gap = 0;
            }
          }
        }
      }
      if (runStart >= 0) {
        const runEnd = W - 1 - gap;
        if (runEnd - runStart >= minLinePx) {
          hSegments.push({ y, x0: runStart, x1: runEnd });
        }
      }
    }

    // Merge vertically adjacent horizontal segments into thick lines (height <= 6px)
    const mergedH = [];
    for (const seg of hSegments) {
      let merged = false;
      for (let i = mergedH.length - 1; i >= Math.max(0, mergedH.length - 40); i--) {
        const m = mergedH[i];
        if (seg.y - m.y1 <= 2 && seg.x0 <= m.x1 + 6 && seg.x1 >= m.x0 - 6) {
          m.x0 = Math.min(m.x0, seg.x0);
          m.x1 = Math.max(m.x1, seg.x1);
          m.y1 = Math.max(m.y1, seg.y);
          merged = true;
          break;
        }
      }
      if (!merged) mergedH.push({ x0: seg.x0, x1: seg.x1, y0: seg.y, y1: seg.y });
    }

    // Keep thin horizontal lines only (<= 5px thick, ignore filled bars/banners)
    const thinHLines = mergedH.filter((m) => m.y1 - m.y0 <= 5);

    // ---- 4B. Vertical line extraction (for box/table detection) ----
    const minVLinePx = Math.floor(10 * scale);
    const mergedV = [];
    if (cfg.detectEmptyBoxes) {
      const vSegments = [];
      for (let x = 8; x < W - 8; x++) {
        let runStart = -1;
        let gap = 0;
        for (let y = 0; y < H; y++) {
          if (dark[y * W + x] === 1) {
            if (runStart < 0) runStart = y;
            gap = 0;
          } else if (runStart >= 0) {
            gap++;
            if (gap > 2) {
              const runEnd = y - gap;
              if (runEnd - runStart >= minVLinePx) {
                vSegments.push({ x, y0: runStart, y1: runEnd });
              }
              runStart = -1;
              gap = 0;
            }
          }
        }
      }
      for (const seg of vSegments) {
        let merged = false;
        for (let i = mergedV.length - 1; i >= Math.max(0, mergedV.length - 40); i--) {
          const m = mergedV[i];
          if (seg.x - m.x1 <= 2 && seg.y0 <= m.y1 + 6 && seg.y1 >= m.y0 - 6) {
            m.y0 = Math.min(m.y0, seg.y0);
            m.y1 = Math.max(m.y1, seg.y1);
            m.x1 = Math.max(m.x1, seg.x);
            merged = true;
            break;
          }
        }
        if (!merged) mergedV.push({ x0: seg.x, x1: seg.x, y0: seg.y0, y1: seg.y1 });
      }
    }
    const thinVLines = mergedV.filter((m) => m.x1 - m.x0 <= 5);

    // ---- 4C. Detect empty rectangular boxes / table cells ----
    const detectedBoxes = [];
    if (cfg.detectEmptyBoxes && thinHLines.length >= 2 && thinVLines.length >= 2) {
      // Cluster x positions of vertical lines and y positions of horizontal lines
      const hSorted = [...thinHLines].sort((a, b) => a.y0 - b.y0);
      const minWpx = cfg.boxMinW * scale;
      const minHpx = cfg.boxMinH * scale;
      const maxHpx = cfg.boxMaxH * scale;
      const maxWpx = W * 0.94;

      // For each top horizontal line, check vertical lines touching it
      for (let hi = 0; hi < hSorted.length; hi++) {
        const top = hSorted[hi];
        const yTop = (top.y0 + top.y1) / 2;

        // Vertical lines that span across top
        const vTouchingTop = thinVLines
          .filter((v) => v.x0 >= top.x0 - 6 && v.x1 <= top.x1 + 6 && v.y0 <= yTop + 6 && v.y1 >= yTop + minHpx)
          .sort((a, b) => a.x0 - b.x0);

        for (let vi = 0; vi < vTouchingTop.length - 1; vi++) {
          const left = vTouchingTop[vi];
          const right = vTouchingTop[vi + 1];
          const cellW = right.x0 - left.x1;
          if (cellW < minWpx || cellW > maxWpx) continue;

          // Find closest bottom horizontal line spanning left..right
          const xL = (left.x0 + left.x1) / 2;
          const xR = (right.x0 + right.x1) / 2;
          let bottom = null;
          for (let hj = hi + 1; hj < hSorted.length; hj++) {
            const cand = hSorted[hj];
            const yCand = (cand.y0 + cand.y1) / 2;
            const dy = yCand - yTop;
            if (dy < minHpx) continue;
            if (dy > maxHpx) break;
            if (cand.x0 <= xL + 6 && cand.x1 >= xR - 6 && left.y1 >= yCand - 6 && right.y1 >= yCand - 6) {
              bottom = cand;
              break;
            }
          }
          if (!bottom) continue;

          const yBot = (bottom.y0 + bottom.y1) / 2;
          const cellH = yBot - yTop;

          // Check interior emptiness (avoid text-filled cells and shaded bars)
          const padX = Math.max(4, Math.min(8, cellW * 0.06));
          const padY = Math.max(3, Math.min(6, cellH * 0.14));
          const inkInside = pixelDensity(xL + padX, yTop + padY, xR - padX, yBot - padY, dark);
          const textInside = pixelDensity(xL + padX, yTop + padY, xR - padX, yBot - padY, textMask);

          if (inkInside < 0.025 && textInside < 0.04) {
            const rect = {
              x: (xL + 2) / scale,
              y: (yTop + 1.5) / scale,
              w: Math.max(20, (cellW - 4) / scale),
              h: Math.max(11, (cellH - 3) / scale),
            };
            const label = findNearbyLabel(rect, lines, 'left') || findNearbyLabel(rect, lines, 'above');
            const type = inferFieldType(label, rect.w, rect.h);
            detectedBoxes.push(rect);
            fields.push({
              id: uid('box'),
              page: pageNum,
              x: rect.x,
              y: rect.y,
              w: rect.w,
              h: rect.h,
              label: label || 'Case vide',
              type,
              value: '',
              checked: false,
              source: 'box',
              bold: true,
              fontSize: computeIdealFontSize(rect.h, type),
              placeholder: inferPlaceholder(type, label),
            });
          }
        }
      }
    }

    // ---- 4D. Detect standalone horizontal fill-in lines (not already part of a box) ----
    for (const hl of thinHLines) {
      const lineW = (hl.x1 - hl.x0) / scale;
      // Skip full-page decorative divider lines
      if (lineW > viewport.width * 0.88) continue;

      const yLine = (hl.y0 + hl.y1) / 2;
      const boxH = 14.5;
      const boxHpx = boxH * scale;
      const rect = {
        x: hl.x0 / scale,
        y: (yLine - boxHpx + 1.5) / scale,
        w: lineW,
        h: boxH,
      };

      // Skip if line is inside an already detected empty box border
      if (detectedBoxes.some((b) => Math.abs(rect.y + rect.h - (b.y + b.h)) < 4 && overlapRatio({ ...rect, h: 6 }, { ...b, y: b.y + b.h - 4, h: 8 }) > 0.6)) {
        continue;
      }

      // Check area immediately above the line: should be mostly clear (no text sitting on it)
      const areaAboveDark = pixelDensity(hl.x0 + 4, yLine - Math.floor(11 * scale), hl.x1 - 4, yLine - 3, dark);
      const areaAboveText = pixelDensity(hl.x0 + 4, yLine - Math.floor(11 * scale), hl.x1 - 4, yLine - 3, textMask);

      if (areaAboveDark > 0.045 || areaAboveText > 0.12) continue;

      // Also skip top border of a solid header or line directly under a big heading title
      const label = findNearbyLabel(rect, lines, 'left');
      const labelBelow = !label ? findNearbyLabel(rect, lines, 'above') : '';
      // If there's no label to the left or immediately above/below and line is very wide, probably decorative
      if (!label && !labelBelow && lineW > viewport.width * 0.5) continue;

      // If this horizontal line is actually an underline *directly beneath* a title text (close text above within 5px)
      const textTouchBelow = pixelDensity(hl.x0 + 2, yLine + 2, hl.x1 - 2, yLine + 6, textMask);
      if (textTouchBelow > 0.35 && !label) continue;

      const finalLabel = label || labelBelow || findNearbyLabel(rect, lines, 'left');
      const type = inferFieldType(finalLabel, rect.w, rect.h);
      fields.push({
        id: uid('ln'),
        page: pageNum,
        x: rect.x + 1,
        y: rect.y,
        w: Math.max(24, rect.w - 2),
        h: rect.h,
        label: finalLabel || 'Ligne à remplir',
        type,
        value: '',
        checked: false,
        source: 'line',
        bold: true,
        fontSize: computeIdealFontSize(rect.h, type),
        placeholder: inferPlaceholder(type, finalLabel),
      });
    }

    // ---- 4E. Detect small empty square checkboxes drawn with vectors ----
    const minChk = Math.floor(7.5 * scale);
    const maxChk = Math.floor(18 * scale);
    const hShort = mergedH.filter((m) => {
      const w = m.x1 - m.x0;
      return m.y1 - m.y0 <= 4 && w >= minChk && w <= maxChk;
    });
    for (let i = 0; i < hShort.length; i++) {
      const top = hShort[i];
      const w = top.x1 - top.x0;
      for (let j = i + 1; j < hShort.length; j++) {
        const bot = hShort[j];
        const dy = bot.y0 - top.y1;
        if (dy < minChk - 3) continue;
        if (dy > maxChk + 3) break;
        if (Math.abs(bot.x0 - top.x0) > 3 || Math.abs(bot.x1 - top.x1) > 3) continue;
        if (Math.abs(w - (bot.y1 - top.y0)) > 5) continue;

        // Verify left and right vertical edges are dark
        const leftEdge = pixelDensity(top.x0 - 1, top.y0 + 1, top.x0 + 2, bot.y1 - 1, dark);
        const rightEdge = pixelDensity(top.x1 - 2, top.y0 + 1, top.x1 + 1, bot.y1 - 1, dark);
        if (leftEdge < 0.55 || rightEdge < 0.55) continue;

        // Verify interior is mostly white
        const innerInk = pixelDensity(top.x0 + 3, top.y1 + 2, top.x1 - 3, bot.y0 - 2, dark);
        if (innerInk > 0.08) continue;

        const rect = {
          x: top.x0 / scale,
          y: top.y0 / scale,
          w: (top.x1 - top.x0) / scale,
          h: (bot.y1 - top.y0) / scale,
        };
        const label = findNearbyLabel(rect, lines, 'right') || 'Case à cocher';
        fields.push({
          id: uid('chk'),
          page: pageNum,
          x: rect.x,
          y: rect.y,
          w: rect.w,
          h: rect.h,
          label,
          type: 'checkbox',
          value: '',
          checked: false,
          source: 'box',
          bold: true,
          fontSize: Math.max(9, Math.min(13, rect.h * 0.85)),
          placeholder: '',
        });
        break;
      }
    }

    return { fields, lines, imgData, W, H, scale };
  }

  function rgbToHex(r, g, b) {
    const h = (n) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, '0');
    return `#${h(r)}${h(g)}${h(b)}`;
  }

  function median(arr) {
    if (!arr.length) return 255;
    const s = [...arr].sort((a, b) => a - b);
    return s[Math.floor(s.length / 2)];
  }

  /**
   * Sample local background color (around box border) and foreground ink color (highest contrast inside box).
   */
  function sampleColorsForRect(rect, imgData, W, H, scale) {
    if (!imgData || !W || !H) {
      return { bgColor: '#ffffff', inkColor: '#000000' };
    }
    const x0 = Math.max(0, Math.floor(rect.x * scale));
    const y0 = Math.max(0, Math.floor(rect.y * scale));
    const x1 = Math.min(W - 1, Math.ceil((rect.x + rect.w) * scale));
    const y1 = Math.min(H - 1, Math.ceil((rect.y + rect.h) * scale));

    // Sample perimeter ring 2-4px outside text rect for true background color
    const bgR = [], bgG = [], bgB = [];
    const pad = 2;
    const pushPx = (px, py) => {
      if (px < 0 || py < 0 || px >= W || py >= H) return;
      const idx = (py * W + px) * 4;
      bgR.push(imgData[idx]);
      bgG.push(imgData[idx + 1]);
      bgB.push(imgData[idx + 2]);
    };
    const stepX = Math.max(1, Math.floor((x1 - x0) / 24));
    for (let x = x0; x <= x1; x += stepX) {
      pushPx(x, Math.max(0, y0 - pad));
      pushPx(x, Math.min(H - 1, y1 + pad));
    }
    const stepY = Math.max(1, Math.floor((y1 - y0) / 8));
    for (let y = y0; y <= y1; y += stepY) {
      pushPx(Math.max(0, x0 - pad), y);
      pushPx(Math.min(W - 1, x1 + pad), y);
    }

    const mr = median(bgR);
    const mg = median(bgG);
    const mb = median(bgB);
    const bgColor = rgbToHex(mr, mg, mb);

    // Find highest-contrast pixel inside rect as representative ink color
    let bestDist = -1;
    let ir = 0, ig = 0, ib = 0;
    const inStepX = Math.max(1, Math.floor((x1 - x0) / 40));
    const inStepY = Math.max(1, Math.floor((y1 - y0) / 16));
    for (let y = y0; y <= y1; y += inStepY) {
      for (let x = x0; x <= x1; x += inStepX) {
        const idx = (y * W + x) * 4;
        const r = imgData[idx], g = imgData[idx + 1], b = imgData[idx + 2];
        const dist = Math.abs(r - mr) + Math.abs(g - mg) + Math.abs(b - mb);
        if (dist > bestDist) {
          bestDist = dist;
          ir = r; ig = g; ib = b;
        }
      }
    }
    // Fall back to dark black/white depending on bg luminance if contrast is too low
    const bgLum = mr * 0.299 + mg * 0.587 + mb * 0.114;
    const inkColor = bestDist >= 45 ? rgbToHex(ir, ig, ib) : (bgLum < 128 ? '#ffffff' : '#000000');
    return { bgColor, inkColor };
  }

  function inferFontStyleFromPdf(fontName, styles) {
    const st = (styles && fontName && styles[fontName]) || {};
    const hint = `${fontName || ''} ${st.fontFamily || ''}`.toLowerCase();
    const isBold = /bold|black|heavy|demi|semi|medium|bd\b|b\b/i.test(hint) && !/nobold|regular/i.test(hint);
    let fontFamily = 'helvetica';
    if (/courier|mono|consolas|fixed/i.test(hint)) fontFamily = 'courier';
    else if (/times|serif|georgia|garamond|cambria/i.test(hint) && !/sans/i.test(hint)) fontFamily = 'times';
    return { isBold, fontFamily };
  }

  /**
   * Extract ALL already-present PDF text blocks (filled values AND subtitles/labels)
   * so the user can edit, move, restyle, or delete any existing element on the PDF.
   */
  function extractExistingTextBlocks(lines, styles, imgData, W, H, scale, pageNum, emptyFields) {
    const blocks = [];
    const BLANK_STRIP_RE = /(_{3,}|\.{4,}|…{2,}|·{4,}|-{5,})/g;

    for (const line of lines) {
      // Split line into clean text chunks, stripping inline blank runs (____, ....)
      const subItems = [];
      for (const it of line.items) {
        if (!it.str) continue;
        // Split around blank sequences while preserving accurate horizontal bounds
        const len = Math.max(1, it.str.length);
        const charW = it.w > 0 ? it.w / len : it.fontSize * 0.5;
        let lastIdx = 0;
        let m;
        BLANK_STRIP_RE.lastIndex = 0;
        while ((m = BLANK_STRIP_RE.exec(it.str)) !== null) {
          const piece = it.str.slice(lastIdx, m.index);
          const trimmed = piece.trim();
          if (trimmed && !/^[\u2610\u25A1\u25A2\u274F\u2751]$/.test(trimmed)) {
            const leadSpaces = piece.length - piece.trimStart().length;
            subItems.push({
              ...it,
              str: trimmed,
              x: it.x + (lastIdx + leadSpaces) * charW,
              w: Math.max(6, trimmed.length * charW),
            });
          }
          lastIdx = m.index + m[0].length;
        }
        const tail = it.str.slice(lastIdx);
        const trimmedTail = tail.trim();
        if (trimmedTail && !/^[\u2610\u25A1\u25A2\u274F\u2751]+$/.test(trimmedTail)) {
          const leadSpaces = tail.length - tail.trimStart().length;
          subItems.push({
            ...it,
            str: trimmedTail,
            x: it.x + (lastIdx + leadSpaces) * charW,
            w: Math.max(6, trimmedTail.length * charW),
          });
        }
      }

      // Group adjacent subItems into readable movable phrases
      const groups = [];
      for (const si of subItems) {
        const last = groups[groups.length - 1];
        const gap = last ? si.x - (last.x + last.w) : Infinity;
        const maxGap = Math.max(9, Math.min(last?.fontSize || si.fontSize, si.fontSize) * 1.15);
        const sameStyleSize = last ? Math.abs(last.fontSize - si.fontSize) <= 2.2 : false;
        // Split after a colon followed by a slightly larger gap so "Nom :" and "YASSINE" stay separate!
        const lastEndsColon = last && /:\s*$/.test(last.str) && gap > 3.2;

        if (last && sameStyleSize && gap >= -5 && gap <= maxGap && !lastEndsColon) {
          last.str += (gap > 1.8 ? ' ' : '') + si.str;
          last.w = Math.max(last.x + last.w, si.x + si.w) - last.x;
          last.y = Math.min(last.y, si.y);
          last.h = Math.max(last.h, si.h);
          last.baselineY = (last.baselineY + si.baselineY) / 2;
          last.fontSize = Math.max(last.fontSize, si.fontSize);
        } else {
          groups.push({ ...si });
        }
      }

      for (const g of groups) {
        const text = g.str.replace(/\s+/g, ' ').trim();
        if (!text) continue;
        // Skip pure punctuation noise like ":" or "|"
        if (!/[a-zA-Z0-9À-ÿ\u0600-\u06FF]/.test(text)) continue;

        const padX = 1.5;
        const padY = 1.0;
        const rect = {
          x: Math.max(0, g.x - padX),
          y: Math.max(0, g.y - padY),
          w: Math.max(14, g.w + padX * 2),
          h: Math.max(10, g.h + padY * 2),
        };

        // Sample original background + ink color from rendered canvas
        const { bgColor, inkColor } = sampleColorsForRect(rect, imgData, W, H, scale);
        const { isBold, fontFamily } = inferFontStyleFromPdf(g.fontName, styles);

        // Classify as 'subtitle' (form labels / section titles / captions) vs 'existing' (values / content)
        const endsColon = /:\s*$/.test(text);
        const isSectionNum = /^\s*\d+[\.\)]\s+[A-ZÀ-Ÿ]/.test(text);
        const isUpperTitle = text.length >= 4 && text === text.toUpperCase() && /[A-Z]{3,}/.test(text) && !/\d{5,}/.test(text);
        const isKnownLabel = text.split(/\s+/).length <= 7 && FORM_LABEL_RE.test(text);
        const nearEmptyField = emptyFields.some((ef) => {
          if (ef.page !== pageNum) return false;
          const sameRow = Math.abs((ef.y + ef.h / 2) - (rect.y + rect.h / 2)) <= 12;
          const leftOf = rect.x + rect.w <= ef.x + 12 && ef.x - (rect.x + rect.w) <= 60;
          const aboveOf = Math.abs(ef.y - (rect.y + rect.h)) <= 14 && rect.x < ef.x + ef.w && rect.x + rect.w > ef.x - 10;
          return (sameRow && leftOf) || aboveOf;
        });

        const isSubtitle =
          endsColon ||
          isSectionNum ||
          (isUpperTitle && text.split(/\s+/).length <= 10) ||
          (isBold && text.length <= 45) ||
          (nearEmptyField && isKnownLabel);

        const source = isSubtitle ? 'subtitle' : 'existing';

        blocks.push({
          id: uid(isSubtitle ? 'sub' : 'ext'),
          page: pageNum,
          x: rect.x,
          y: rect.y,
          w: rect.w,
          h: rect.h,
          origX: rect.x,
          origY: rect.y,
          origW: rect.w,
          origH: rect.h,
          origValue: text,
          origFontSize: Math.max(6.5, Math.min(28, g.fontSize)),
          origBold: isBold,
          origColor: inkColor,
          origFontFamily: fontFamily,
          bgColor,
          label: isSubtitle ? `Sous-titre` : `Texte existant`,
          type: 'text',
          value: text,
          checked: false,
          source,
          bold: isBold,
          fontSize: Math.max(6.5, Math.min(28, Math.round(g.fontSize * 2) / 2)),
          fontFamily,
          color: inkColor,
          modified: false,
          deleted: false,
          placeholder: '',
        });
      }
    }

    return blocks;
  }

  /**
   * Deduplicate overlapping fields using source priority and sort reading-order.
   */
  function deduplicateAndSort(rawFields) {
    const priority = { acroform: 5, pattern: 4, line: 3, box: 2, label: 1, manual: 6 };
    const sorted = [...rawFields].sort((a, b) => {
      const pa = priority[a.source] || 0;
      const pb = priority[b.source] || 0;
      if (pa !== pb) return pb - pa;
      // Prefer fields that have a meaningful non-generic label
      const ga = /^(champ|ligne|case)\b/i.test(a.label) ? 0 : 1;
      const gb = /^(champ|ligne|case)\b/i.test(b.label) ? 0 : 1;
      if (ga !== gb) return gb - ga;
      return b.w * b.h - a.w * a.h;
    });

    const kept = [];
    for (const f of sorted) {
      // Drop tiny invalid boxes
      if (f.type !== 'checkbox' && (f.w < 18 || f.h < 8)) continue;
      let dup = false;
      for (const k of kept) {
        if (k.page !== f.page) continue;
        // Don't merge a checkbox with a large text box unless very tight
        if (k.type === 'checkbox' && f.type === 'checkbox') {
          if (overlapRatio(k, f) > 0.35 || (Math.abs(k.x - f.x) < 6 && Math.abs(k.y - f.y) < 6)) {
            dup = true;
            break;
          }
          continue;
        }
        if (k.type !== f.type && (k.type === 'checkbox' || f.type === 'checkbox')) {
          if (rectsOverlapArea(k, f) > 0.5 * Math.min(k.w * k.h, f.w * f.h)) {
            // Keep checkbox over huge label gap
            dup = true;
            break;
          }
          continue;
        }
        const ov = overlapRatio(k, f);
        const sameRow = Math.abs((k.y + k.h / 2) - (f.y + f.h / 2)) < Math.max(8, Math.min(k.h, f.h) * 0.65);
        const xOverlap = Math.min(k.x + k.w, f.x + f.w) - Math.max(k.x, f.x);
        if (ov > 0.42 || (sameRow && xOverlap > Math.min(k.w, f.w) * 0.5)) {
          // Inherit better label if existing label is generic
          if (/^(champ|ligne|case)\b/i.test(k.label) && f.label && !/^(champ|ligne|case)\b/i.test(f.label)) {
            k.label = f.label;
            k.type = f.source === 'acroform' ? k.type : inferFieldType(k.label, k.w, k.h);
            k.placeholder = inferPlaceholder(k.type, k.label);
          }
          dup = true;
          break;
        }
      }
      if (!dup) kept.push(f);
    }

    // Sort top-to-bottom (row-snapped), then left-to-right
    kept.sort((a, b) => {
      if (a.page !== b.page) return a.page - b.page;
      const ay = a.y + a.h / 2;
      const by = b.y + b.h / 2;
      if (Math.abs(ay - by) > 7) return ay - by;
      return a.x - b.x;
    });

    // Ensure readable unique labels for identical duplicates
    const counts = {};
    for (const f of kept) {
      const key = `${f.page}:${f.label.toLowerCase()}`;
      counts[key] = (counts[key] || 0) + 1;
    }
    const seen = {};
    for (const f of kept) {
      const key = `${f.page}:${f.label.toLowerCase()}`;
      if (counts[key] > 1 && /^(champ|ligne|case|option)\b/i.test(f.label)) {
        seen[key] = (seen[key] || 0) + 1;
        f.label = `${f.label} #${seen[key]}`;
      }
    }

    return kept;
  }

  /**
   * Scan a single PDF.js page object.
   */
  async function scanPage(pdfPage, pageNum, sensitivity = 'normal') {
    const cfg = SENSITIVITY_CONFIG[sensitivity] || SENSITIVITY_CONFIG.normal;
    const viewport = pdfPage.getViewport({ scale: 1 });
    const textContent = await pdfPage.getTextContent({ includeMarkedContent: false });
    const textBoxes = textContent.items
      .map((it) => textItemToVisualBox(it, viewport))
      .filter(Boolean);
    const lines = groupIntoLines(textBoxes);

    const acroFields = await detectAcroFormFields(pdfPage, viewport, pageNum, lines);
    const textFields = detectTextLayerFields(lines, viewport.width, pageNum, cfg);
    const { fields: visualFields, imgData, W, H, scale } = await detectVisualFields(pdfPage, viewport, textBoxes, pageNum, cfg);

    const all = deduplicateAndSort([...acroFields, ...textFields, ...visualFields]);
    const existingTexts = extractExistingTextBlocks(lines, textContent.styles, imgData, W, H, scale, pageNum, all);

    return {
      pageNum,
      width: viewport.width,
      height: viewport.height,
      fields: all,
      existingTexts,
      hasTextLayer: textBoxes.length > 0,
    };
  }

  global.PDFSmartScanner = {
    scanPage,
    inferFieldType,
    inferPlaceholder,
    computeIdealFontSize,
    uid,
  };
})(window);
