// Interactive review session UI supporting all 4 item types (IDEA.md §3.1, §6, §7).
import { t } from './i18n.js';

const RATING_BUTTONS = [
  { value: 0, label: '0 · Again', correct: false, cls: 'asr-rate-again' },
  { value: 1, label: '1 · Hard', correct: true, cls: 'asr-rate-hard' },
  { value: 2, label: '2 · Good', correct: true, cls: 'asr-rate-good' },
  { value: 3, label: '3 · Easy', correct: true, cls: 'asr-rate-easy' },
];

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

export function renderReviewCard(container, itemData, { onSubmit, signal }) {
  const strings = t();
  container.replaceChildren();
  const item = itemData?.item;
  const meta = itemData?.meta || {};
  if (!item) {
    const empty = el('div', 'asr-empty');
    empty.append(
      el('h3', '', strings.emptyQueueTitle),
      el('p', 'asr-muted', strings.emptyQueueDesc),
    );
    container.append(empty);
    return;
  }

  const startedAt = performance.now();
  let hintCount = 0;
  let revealed = false;
  let selectedOption = null;
  let selectedErrorType = '';

  const card = el('div', 'asr-card');

  // Header metadata
  const top = el('div', 'asr-card-top');
  top.append(
    el('span', 'asr-pill', strings.types[item.item_type] || item.item_type),
  );
  if (meta.currentRecall !== undefined) {
    top.append(el('span', 'asr-pill', `m(t): ${Math.round(meta.currentRecall * 100)}%`));
  }
  card.append(top);

  // Prompt
  const promptText = item.item_type === 'cloze' && !revealed
    ? item.prompt.replace(/\{\{c\d+::([^}]+)\}\}/g, ' [ _____ ] ')
    : item.prompt.replace(/\{\{c\d+::([^}]+)\}\}/g, ' $1 ');
  const promptEl = el('div', 'asr-prompt', promptText.replace(/\*\*/g, ''));
  card.append(promptEl);

  // Interactive area per item type
  const interactive = el('div', 'asr-interactive');
  if (item.item_type === 'multiple_choice' && Array.isArray(item.options) && item.options.length) {
    item.options.forEach((opt) => {
      const btn = el('button', 'asr-option-btn', opt);
      btn.type = 'button';
      btn.addEventListener('click', () => {
        selectedOption = opt;
        for (const child of interactive.querySelectorAll('.asr-option-btn')) {
          child.classList.toggle('is-selected', child === btn);
        }
      }, { signal });
      interactive.append(btn);
    });
  } else if (item.item_type === 'open_ended' || item.item_type === 'cloze') {
    const textarea = el('textarea', 'asr-textarea');
    textarea.rows = item.item_type === 'open_ended' ? 3 : 2;
    textarea.placeholder = item.item_type === 'cloze'
      ? 'Scrivi il termine mancante...'
      : 'Scrivi la tua risposta prima di rivelare...';
    interactive.append(textarea);
  } else if (item.item_type === 'matching' && Array.isArray(item.pairs) && item.pairs.length) {
    const grid = el('div', 'asr-match-grid');
    item.pairs.forEach((pair) => {
      const row = el('div', 'asr-match-row');
      row.append(
        el('span', 'asr-match-left', pair.left),
        el('span', 'asr-match-arrow', '→'),
        el('span', 'asr-match-right', revealed ? pair.right : '???'),
      );
      grid.append(row);
    });
    interactive.append(grid);
  }
  card.append(interactive);

  // Hint section
  const hintBox = el('div', 'asr-hint-box');
  hintBox.hidden = true;
  if (item.hint) {
    const hintBtn = el('button', 'asr-btn asr-btn-ghost', strings.showHint);
    hintBtn.type = 'button';
    hintBtn.addEventListener('click', () => {
      hintCount++;
      hintBox.hidden = false;
      hintBox.textContent = `${strings.showHint}: ${item.hint}`;
    }, { signal });
    card.append(hintBtn, hintBox);
  }

  // Answer reveal + rating bar
  const answerBox = el('div', 'asr-answer-box');
  answerBox.hidden = true;
  answerBox.append(
    el('div', 'asr-answer-label', strings.expectedAnswer),
    el('div', 'asr-answer-text', item.answer || '—'),
  );

  const errorRow = el('div', 'asr-error-row');
  errorRow.append(el('span', 'asr-muted', `${strings.errorType} `));
  const errSelect = el('select', 'asr-select');
  for (const [val, label] of [
    ['', strings.errNone],
    ['slip', strings.errSlip],
    ['guess', strings.errGuess],
    ['conceptual', strings.errConceptual],
  ]) {
    const opt = el('option', '', label);
    opt.value = val;
    errSelect.append(opt);
  }
  errSelect.addEventListener('change', () => { selectedErrorType = errSelect.value; }, { signal });
  errorRow.append(errSelect);
  answerBox.append(errorRow);

  const ratingBar = el('div', 'asr-rating-bar');
  ratingBar.hidden = true;
  RATING_BUTTONS.forEach(({ value, label, correct, cls }) => {
    const btn = el('button', `asr-btn ${cls}`, label);
    btn.type = 'button';
    btn.addEventListener('click', async () => {
      const responseTimeMs = Math.max(100, Math.round(performance.now() - startedAt));
      for (const b of ratingBar.querySelectorAll('button')) b.disabled = true;
      const isCorrect = item.item_type === 'multiple_choice' && selectedOption !== null && item.answer
        ? selectedOption === item.answer || correct
        : correct;
      await onSubmit({
        item_id: item.id,
        item_type: item.item_type,
        proposition_ids: item.proposition_ids || [],
        kc_ids: item.kc_ids || item.proposition_ids || [],
        response_correct: isCorrect,
        response_rating: value,
        response_time_ms: responseTimeMs,
        hint_used: hintCount > 0,
        hint_count: hintCount,
        error_type: selectedErrorType || undefined,
      });
    }, { signal });
    ratingBar.append(btn);
  });

  const actionRow = el('div', 'asr-actions');
  const revealBtn = el('button', 'asr-btn asr-btn-primary', strings.showAnswer);
  revealBtn.type = 'button';
  revealBtn.addEventListener('click', () => {
    revealed = true;
    answerBox.hidden = false;
    ratingBar.hidden = false;
    revealBtn.hidden = true;
    if (item.item_type === 'cloze') {
      promptEl.textContent = item.prompt.replace(/\{\{c\d+::([^}]+)\}\}/g, ' $1 ').replace(/\*\*/g, '');
    }
    if (item.item_type === 'matching' && Array.isArray(item.pairs)) {
      const rights = interactive.querySelectorAll('.asr-match-right');
      item.pairs.forEach((p, idx) => {
        if (rights[idx]) rights[idx].textContent = p.right;
      });
    }
  }, { signal });

  actionRow.append(revealBtn);

  card.append(actionRow, answerBox, ratingBar);
  container.append(card);
}
