"use strict";

const MIN_SHOW_MINUTES = 1;
const MAX_SHOW_MINUTES = 30;
const ANSWER_SLOT_SECONDS = 20;

function adaptiveQuestionMinutes(minutes) {
  if (!Number.isInteger(minutes) || minutes < MIN_SHOW_MINUTES || minutes > MAX_SHOW_MINUTES) return [];
  // Aim for a question every five minutes and leave at least two minutes for the close.
  const count = Math.floor((minutes - 2) / 5);
  if (count < 1) return [];
  const interval = Math.min(6, Math.floor(minutes / 2), Math.floor((minutes - 2) / count));
  return Array.from({ length: count }, (_, index) => (index + 1) * interval);
}

module.exports = { MIN_SHOW_MINUTES, MAX_SHOW_MINUTES, ANSWER_SLOT_SECONDS, adaptiveQuestionMinutes };
