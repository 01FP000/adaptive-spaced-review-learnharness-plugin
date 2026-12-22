// Bias-free interactive review card: user simply answers, backend grades correctness
// and computes difficulty automatically from deltaT = response_time_ms - expected_time_ms.
import { t } from './i18n.js';

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function shuffle(list) {
  const copy = [...list];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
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
  let selectedOption = null;
  let textInput = null;
  const matchSelections = {};
  let submitted = false;

  const card = el('div', 'asr-card');

  // Header metadata (minimal, non-biasing)
  const top = el('div', 'asr-card-top');
  top.append(el('span', 'asr-pill', strings.types[item.item_type] || item.item_type));
  if (meta.currentRecall !== undefined) {
    top.append(el('span', 'asr-pill', `m(t): ${Math.round(meta.currentRecall * 100)}%`));
  }
  card.append(top);

  // Prompt
  const promptText = item.item_type === 'cloze'
    ? item.prompt.replace(/\{\{c\d+::([^}]+)\}\}/g, ' [ _____ ] ')
    : item.prompt.replace(/\{\{c\d+::([^}]+)\}\}/g, ' $1 ');
  card.append(el('div', 'asr-prompt', promptText.replace(/\*\*/g, '')));

  // Submit button (enabled once user provides an answer)
  const submitBtn = el('button', 'asr-btn asr-btn-primary', strings.submitAnswer);
  submitBtn.type = 'button';

  const updateSubmitEnabled = () => {
    if (submitted) {
      submitBtn.disabled = true;
      return;
    }
    if (item.item_type === 'multiple_choice' && Array.isArray(item.options) && item.options.length) {
      submitBtn.disabled = selectedOption === null;
    } else if (item.item_type === 'matching' && Array.isArray(item.pairs) && item.pairs.length) {
      submitBtn.disabled = item.pairs.some((_, i) => !matchSelections[i]);
    } else if (textInput) {
      submitBtn.disabled = !textInput.value.trim();
    } else {
      submitBtn.disabled = false;
    }
  };

  // Interactive area per item type
  const interactive = el('div', 'asr-interactive');
  if (item.item_type === 'multiple_choice' && Array.isArray(item.options) && item.options.length) {
    item.options.forEach((opt) => {
      const btn = el('button', 'asr-option-btn', opt);
      btn.type = 'button';
      btn.addEventListener('click', () => {
        if (submitted) return;
        selectedOption = opt;
        for (const child of interactive.querySelectorAll('.asr-option-btn')) {
          child.classList.toggle('is-selected', child === btn);
        }
        updateSubmitEnabled();
      }, { signal });
      interactive.append(btn);
    });
  } else if (item.item_type === 'open_ended' || item.item_type === 'cloze') {
    const textarea = el('textarea', 'asr-textarea');
    textarea.rows = item.item_type === 'open_ended' ? 3 : 2;
    textarea.placeholder = item.item_type === 'cloze'
      ? strings.answerPlaceholderCloze
      : strings.answerPlaceholderOpen;
    textarea.addEventListener('input', updateSubmitEnabled, { signal });
    textInput = textarea;
    interactive.append(textarea);
  } else if (item.item_type === 'matching' && Array.isArray(item.pairs) && item.pairs.length) {
    const rightOptions = shuffle(item.pairs.map((p) => p.right));
    const grid = el('div', 'asr-match-grid');
    item.pairs.forEach((pair, idx) => {
      const row = el('div', 'asr-match-row');
      const select = el('select', 'asr-select');
      const placeholder = el('option', '', strings.selectMatch);
      placeholder.value = '';
      select.append(placeholder);
      for (const optionText of rightOptions) {
        const opt = el('option', '', optionText);
        opt.value = optionText;
        select.append(opt);
      }
      select.addEventListener('change', () => {
        matchSelections[idx] = select.value;
        updateSubmitEnabled();
      }, { signal });
      row.append(
        el('span', 'asr-match-left', pair.left),
        el('span', 'asr-match-arrow', '→'),
        select,
      );
      grid.append(row);
    });
    interactive.append(grid);
  }
  card.append(interactive);

  // Optional hint (tracked objectively and factored into auto-difficulty)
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

  submitBtn.addEventListener('click', async () => {
    if (submitted) return;
    submitted = true;
    submitBtn.disabled = true;
    const responseTimeMs = Math.max(100, Math.round(performance.now() - startedAt));

    let userAnswer = '';
    if (item.item_type === 'multiple_choice') {
      userAnswer = selectedOption ?? '';
    } else if (item.item_type === 'matching') {
      userAnswer = { ...matchSelections };
    } else if (textInput) {
      userAnswer = textInput.value.trim();
    }

    await onSubmit({
      item_id: item.id,
      item_type: item.item_type,
      proposition_ids: item.proposition_ids || [],
      kc_ids: item.kc_ids || item.proposition_ids || [],
      user_answer: userAnswer,
      response_time_ms: responseTimeMs,
      hint_used: hintCount > 0,
      hint_count: hintCount,
    });
  }, { signal });

  updateSubmitEnabled();
  const actionRow = el('div', 'asr-actions');
  actionRow.append(submitBtn);
  card.append(actionRow);
  container.append(card);
}
