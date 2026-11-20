/* ──────────────────────────────────────────
   릴스 대본 담당 (2026-11-20, 사용자 결정 "루틴으로 (API 0원)")
   - 직원이 상품을 골라 [릴스 대본 부탁] → reels-agent?action=request → 줄(reels_requests)에 들어감
   - 클라우드 예약 루틴(구독 사용량)이 하루 3번(09·13·17시) 줄 + 새 신상품을 하나씩 처리 → agent_reports(agent=reels)
   - 보고서 = 대본 문서(md) 한 장. 화면은 md를 안전하게(먼저 escHtml) 그려 주고, 복사·내려받기 버튼을 단다.
────────────────────────────────────────── */
const REELS_STATUS = { queued: ['기다리는 중', ''], working: ['쓰는 중', 'warn'], done: ['완료', 'good'], error: ['실패', 'bad'] };

async function reelsRequest() {
  const inp = $('pick-reels'); const v = (inp?.value || '').trim();
  let no = 0;
  const m = v.match(/#(\d+)\s*$/); if (m) no = Number(m[1]);
  else if (/^\d+$/.test(v)) no = Number(v);
  else if (v) { const ps = await pickLoadProducts(); const hit = ps.find(p => p.name.toLowerCase().replace(/\s+/g, '') === v.toLowerCase().replace(/\s+/g, '')) || ps.find(p => p.name.toLowerCase().includes(v.toLowerCase())); if (hit) no = hit.no; }
  if (!no) { toast('상품을 목록에서 골라 주세요 (상품명 입력 후 선택, 또는 상품 번호)'); inp?.focus(); return; }
  const btn = $('run-reels'); btnBusy(btn, '부탁하는 중');
  try {
    const d = await callFn('reels-agent', { action: 'request' }, { method: 'POST', body: JSON.stringify({ product_no: no }) });
    toast(d.already ? '이미 줄에 있는 상품이에요. 다음 루틴 때 나와요' : '부탁했어요. 다음 루틴(09·13·17시)에 대본이 나오면 알림이 와요');
    if (inp) inp.value = '';
    reelsQueueLoad();
  } catch (e) { toast('실패: ' + e.message); }
  finally { btnIdle(btn, '<i class="fa-solid fa-clapperboard"></i> 릴스 대본 부탁'); }
}

/* 홈 카드 아래: 줄 상태 (기다리는 중·쓰는 중은 항상, 완료·실패는 최근 3개) */
async function reelsQueueLoad() {
  const el = $('reels-queue'); if (!el) return;
  let rows;
  try { rows = (await callFn('reels-agent', { action: 'queue' })).rows || []; }
  catch (e) { el.innerHTML = `<div class="muted small">줄을 못 불러왔어요: ${escHtml(e.message)}</div>`; return; }
  const open = rows.filter(r => r.status === 'queued' || r.status === 'working');
  const past = rows.filter(r => r.status === 'done' || r.status === 'error').slice(0, 3);
  const short = n => String(n || '').replace(/^\s*(\([^)]*\)|\[[^\]]*\])\s*/g, '').slice(0, 34);
  const row = r => {
    const [label, cls] = REELS_STATUS[r.status] || [r.status, ''];
    const who = r.source === 'auto' ? '새 신상품' : (r.requested_name ? escHtml(r.requested_name) + ' 부탁' : '부탁');
    const link = r.status === 'done' && r.report_id ? `<a href="#reports/${encodeURIComponent(r.report_id)}">${escHtml(short(r.product_name))}</a>` : escHtml(short(r.product_name) || '#' + r.product_no);
    return `<div class="rq-row"><span class="chip ${cls}">${label}</span> <span class="rq-name">${link}</span> <span class="muted small">${who} · ${relTime(r.created_at)}</span>${r.status === 'error' && r.error ? `<div class="muted small warn-text">${escHtml(r.error)}</div>` : ''}</div>`;
  };
  el.innerHTML = `<div class="rq">${open.length ? `<div class="muted small">다음 루틴(09·13·17시)에 쓸 상품 ${open.length}개</div>${open.map(row).join('')}` : '<div class="muted small">줄이 비어 있어요. 새 신상품은 루틴이 알아서 찾아요.</div>'}${past.length ? `<div class="muted small" style="margin-top:6px;">최근</div>${past.map(row).join('')}` : ''}</div>`;
}

/* ── 아주 작은 md 그리기: 먼저 전부 escHtml → 제목·표·목록·인용·굵게·체크박스·구분선만 ── */
function reelsMd(md) {
  const inline = s => s.replace(/\*\*(.+?)\*\*/g, '<b>$1</b>').replace(/`([^`]+)`/g, '<code>$1</code>');
  const lines = escHtml(String(md || '')).replace(/\r/g, '').split('\n');
  const out = []; let i = 0;
  const isRow = l => /^\s*\|.*\|\s*$/.test(l);
  const cells = l => l.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map(c => c.trim());
  while (i < lines.length) {
    const l = lines[i];
    if (!l.trim()) { i++; continue; }
    if (/^```/.test(l)) { const buf = []; i++; while (i < lines.length && !/^```/.test(lines[i])) buf.push(lines[i++]); i++; out.push(`<pre class="md-pre">${buf.join('\n')}</pre>`); continue; }
    const h = l.match(/^(#{1,4})\s+(.*)$/); if (h) { const n = Math.min(4, h[1].length + 1); out.push(`<h${n} class="md-h">${inline(h[2])}</h${n}>`); i++; continue; }
    if (/^\s*(-{3,}|\*{3,})\s*$/.test(l)) { out.push('<hr class="md-hr">'); i++; continue; }
    if (isRow(l) && i + 1 < lines.length && /^\s*\|?\s*:?-{2,}/.test(lines[i + 1])) {
      const head = cells(l); i += 2; const body = [];
      while (i < lines.length && isRow(lines[i])) body.push(cells(lines[i++]));
      const star = body.some(r => /^★/.test(r[0] || ''));
      out.push(`<div class="tbl-wrap"><table class="md-tbl ${star ? 'md-script' : ''}"><thead><tr>${head.map(c => `<th>${inline(c)}</th>`).join('')}</tr></thead><tbody>${body.map(r => `<tr class="${/^★/.test(r[0] || '') ? 'star' : ''}">${r.map(c => `<td>${inline(c)}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`);
      continue;
    }
    if (/^&gt;\s?/.test(l)) { const buf = []; while (i < lines.length && /^&gt;\s?/.test(lines[i])) buf.push(inline(lines[i++].replace(/^&gt;\s?/, ''))); out.push(`<blockquote class="md-q">${buf.join('<br>')}</blockquote>`); continue; }
    if (/^\s*([-*]|\d+\.)\s+/.test(l)) {
      const ordered = /^\s*\d+\./.test(l); const buf = [];
      while (i < lines.length && /^\s*([-*]|\d+\.)\s+/.test(lines[i])) {
        let t = lines[i++].replace(/^\s*([-*]|\d+\.)\s+/, '');
        const cb = t.match(/^\[( |x)\]\s*(.*)$/i);
        buf.push(cb ? `<li class="md-cb"><input type="checkbox" ${cb[1].toLowerCase() === 'x' ? 'checked' : ''}> ${inline(cb[2])}</li>` : `<li>${inline(t)}</li>`);
      }
      out.push(ordered ? `<ol class="md-list">${buf.join('')}</ol>` : `<ul class="md-list">${buf.join('')}</ul>`);
      continue;
    }
    const buf = []; while (i < lines.length && lines[i].trim() && !/^(#{1,4}\s|\s*\||&gt;|```|\s*([-*]|\d+\.)\s+)/.test(lines[i])) buf.push(inline(lines[i++]));
    if (buf.length) out.push(`<p class="md-p">${buf.join('<br>')}</p>`); else i++;
  }
  return out.join('');
}

function reelsReportHtml(r) {
  const rp = r.report || {};
  const eps = (rp.episodes || []).map((e, i) => `<div class="li"><b>${/^\s*[①②]/.test(e.title || '') ? '' : (i ? '② ' : '① ')}${escHtml(e.title)}</b>${e.first_line ? `<div class="muted small">첫 문장: ${escHtml(e.first_line)}</div>` : ''}</div>`).join('');
  const from = rp.source === 'auto' ? '새 신상품이라 루틴이 알아서 썼어요' : (rp.requested_name ? `${escHtml(rp.requested_name)} 님이 부탁한 상품` : '부탁받은 상품');
  return `<div class="headline mood-neutral"><div class="h-text">${escHtml(rp.headline || '')}</div>
      <ul>${(rp.summary || []).map(s => `<li>${escHtml(s)}</li>`).join('')}</ul>
      <div class="muted small" style="margin-top:6px;"><i class="fa-solid fa-clapperboard"></i> ${from} · 상품 #${escHtml(String(rp.product_no || ''))} · 구독 사용량으로 작성(API 비용 0)</div>
    </div>
    ${eps ? `<div class="box"><h3><i class="fa-solid fa-film" style="color:#db2777;"></i> 대본 2편</h3>${eps}</div>` : ''}
    <div class="reels-tools">
      <button class="btn ghost sm" onclick="reelsCopy('${r.id}')"><i class="fa-regular fa-copy"></i> 문서 복사</button>
      <button class="btn ghost sm" onclick="reelsDownload('${r.id}')"><i class="fa-solid fa-download"></i> md 파일 받기</button>
    </div>
    <div class="box md-doc">${reelsMd(rp.markdown)}</div>`;
}
function reelsRow(id) { return (__reportsCache || []).find(x => x.id === id); }
async function reelsCopy(id) {
  const r = reelsRow(id); if (!r) return;
  try { await navigator.clipboard.writeText(r.report.markdown || ''); toast('문서를 복사했어요'); } catch { toast('복사하지 못했어요'); }
}
function reelsDownload(id) {
  const r = reelsRow(id); if (!r) return;
  const name = String(r.report.product_name || '상품').replace(/^\s*(\([^)]*\)|\[[^\]]*\])\s*/g, '').replace(/\s*\([^)]*\)\s*$/, '').replace(/[\\/:*?"<>|\s]+/g, '');
  const blob = new Blob([r.report.markdown || ''], { type: 'text/markdown;charset=utf-8' });
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob);
  a.download = `릴스대본_${name}_${String(r.report_date).replace(/-/g, '')}.md`; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}
