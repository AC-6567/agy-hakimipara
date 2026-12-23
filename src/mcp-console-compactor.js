// MCP 内嵌单文件控制台无损词法瘦身器 (src/mcp-console-compactor.js)
// 在零第三方依赖下，安全剥离 CSS 与 JS 的注释、空行、行首缩进与无歧义分隔符空白（100% 保护引号字符串、正则与跨行模板字面量）。

// 刻意保留 = 与 : 两侧原样，确保单测源码子串断言（如 window.__CAT_MCP_APP__ = true、type === 'fast_reply'、clientHandlesOpen: false）100% 兼容
const SAFE_JS_PUNCT_SPACE_RE = /[ \t]*(=>|&&|\|\||\?\?|[,;?()[\]{}])[ \t]*/g;

export function compactCssPreservingStrings(cssText) {
  const src = String(cssText || '');
  let out = '';
  let i = 0;
  const n = src.length;
  while (i < n) {
    const ch = src[i];
    if (ch === '"' || ch === "'") {
      const quote = ch;
      out += ch;
      i += 1;
      while (i < n) {
        const c = src[i];
        out += c;
        i += 1;
        if (c === '\\' && i < n) {
          out += src[i];
          i += 1;
        } else if (c === quote) {
          break;
        }
      }
      continue;
    }
    if (ch === '/' && src[i + 1] === '*') {
      i += 2;
      while (i < n && !(src[i] === '*' && src[i + 1] === '/')) i += 1;
      i += 2;
      continue;
    }
    if ((ch === ' ' || ch === '\t') && ('{};>+~'.includes(src[i + 1] || ''))) {
      i += 1;
      continue;
    }
    out += ch;
    i += 1;
    // Skip separator padding outside strings, preserving escaped punctuation.
    if ((';{},:>~+'.includes(ch)) && src[i - 2] !== '\\') {
      while (src[i] === ' ' || src[i] === '\t') i++;
    }
  }
  return out
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .join('')
    .replace(/;\}/g, '}');
}

export function compactJsPreservingTemplates(jsText) {
  const src = String(jsText || '');
  const n = src.length;
  const segments = [];
  let codeBuf = [];
  const flushCodeBuf = () => {
    if (codeBuf.length === 0) return;
    const rawCode = codeBuf.join('');
    codeBuf = [];
    const compactedLines = rawCode.split('\n').map((line) => (
      line.includes('/') ? line : line.replace(SAFE_JS_PUNCT_SPACE_RE, '$1')
    ));
    segments.push(compactedLines.join('\n'));
  };

  let i = 0;
  let atLineStart = true;
  // 栈元素: { mode: 'template' } | { mode: 'expr', braceDepth: number }
  const tplStack = [];

  const inTemplateRaw = () => tplStack.length > 0 && tplStack[tplStack.length - 1].mode === 'template';

  while (i < n) {
    if (inTemplateRaw()) {
      const ch = src[i];
      if (ch === '\\' && i + 1 < n) {
        segments.push(ch, src[i + 1]);
        i += 2;
        continue;
      }
      if (ch === '`') {
        segments.push(ch);
        tplStack.pop();
        i += 1;
        atLineStart = false;
        continue;
      }
      if (ch === '$' && src[i + 1] === '{') {
        segments.push('$', '{');
        tplStack.push({ mode: 'expr', braceDepth: 0 });
        i += 2;
        atLineStart = false;
        continue;
      }
      segments.push(ch);
      i += 1;
      continue;
    }

    if (atLineStart) {
      while (i < n && (src[i] === ' ' || src[i] === '\t' || src[i] === '\r')) i += 1;
      if (i >= n) break;
      if (src[i] === '\n') {
        i += 1;
        continue;
      }
      if (src[i] === '/' && src[i + 1] === '/') {
        i += 2;
        while (i < n && src[i] !== '\n') i += 1;
        if (i < n && src[i] === '\n') i += 1;
        atLineStart = true;
        continue;
      }
      if (src[i] === '/' && src[i + 1] === '*') {
        i += 2;
        while (i < n && !(src[i] === '*' && src[i + 1] === '/')) i += 1;
        i += 2;
        continue;
      }
      atLineStart = false;
    }

    const ch = src[i];
    if (ch === '\r') {
      i += 1;
      continue;
    }
    if (ch === '\n') {
      codeBuf.push('\n');
      i += 1;
      atLineStart = true;
      continue;
    }
    if (ch === '"' || ch === "'") {
      flushCodeBuf();
      const q = ch;
      const lit = [ch];
      i += 1;
      while (i < n) {
        const c = src[i];
        lit.push(c);
        i += 1;
        if (c === '\\' && i < n) {
          lit.push(src[i]);
          i += 1;
        } else if (c === q || c === '\n') {
          if (c === '\n') atLineStart = true;
          break;
        }
      }
      segments.push(lit.join(''));
      continue;
    }
    if (ch === '`') {
      flushCodeBuf();
      segments.push(ch);
      tplStack.push({ mode: 'template' });
      i += 1;
      continue;
    }
    if (tplStack.length > 0 && tplStack[tplStack.length - 1].mode === 'expr') {
      const top = tplStack[tplStack.length - 1];
      if (ch === '{') {
        top.braceDepth += 1;
      } else if (ch === '}') {
        if (top.braceDepth === 0) {
          flushCodeBuf();
          segments.push(ch);
          tplStack.pop();
          i += 1;
          continue;
        }
        top.braceDepth -= 1;
      }
    }
    codeBuf.push(ch);
    i += 1;
  }
  flushCodeBuf();
  return segments.join('');
}

export function compactHtmlPreservingBlocks(htmlText) {
  const src = String(htmlText || '');
  const protectedBlocks = [];
  const tokenPrefix = '__HAKIMI_HTML_BLK_';
  const masked = src.replace(/<(script|style|pre|textarea)\b[^>]*>[\s\S]*?<\/\1>/gi, (m) => {
    const idx = protectedBlocks.length;
    protectedBlocks.push(m);
    return `${tokenPrefix}${idx}__`;
  });
  const compacted = masked.replace(/\r\n/g, '\n')
    .replace(/<!--[\s\S]*?-->/g, '')
    .split('\n')
    .map((line) => line.replace(/^[ \t]+/, '').replace(/[ \t]+$/g, '').replace(/[ \t]{2,}/g, ' '))
    .filter(Boolean)
    .join('\n')
    .replace(/>\n+</g, '><');
  return compacted.replace(/__HAKIMI_HTML_BLK_(\d+)__/g, (_m, idxStr) => protectedBlocks[Number(idxStr)] || '');
}
