import assert from 'node:assert/strict'
import { test } from 'node:test'

import { clauses, sentencesIn } from './clauses.ts'

test('a long sentence is spoken a clause at a time', () => {
  assert.deepEqual(clauses('Good morning everyone and welcome, today we look at the budget for next year; then we vote.'), [
    'Good morning everyone and welcome,',
    'today we look at the budget for next year; then we vote.',
  ])
})

test('short pieces stay with their neighbours, so a voice never says one word on its own', () => {
  assert.deepEqual(clauses('Yes, well, I think so.'), ['Yes, well, I think so.'])
  assert.deepEqual(clauses('So, as I was saying about the plan, yes.'), ['So, as I was saying about the plan, yes.'])
})

test('a sentence without a break is one clause, and nothing is no clause', () => {
  assert.deepEqual(clauses('Hello there'), ['Hello there'])
  assert.deepEqual(clauses('   '), [])
})

test('text is cut into its sentences, whatever ends them', () => {
  assert.deepEqual(sentencesIn("That didn't seem to make sense to me. It certainly wasn't fair! Was it?"), [
    "That didn't seem to make sense to me.",
    "It certainly wasn't fair!",
    'Was it?',
  ])
  assert.deepEqual(sentencesIn('Und was? Öffnen Sie die Datei.'), ['Und was?', 'Öffnen Sie die Datei.'])
  assert.deepEqual(sentencesIn('  '), [])
})

test('an abbreviation, a number and a lower-case word end no sentence', () => {
  for (const text of ['Herr Dr. Müller kommt z. B. Montag.', 'It costs 3.50 euros.', 'Wir senden Bilder usw. Danach folgt mehr.', 'Well... maybe.']) {
    assert.deepEqual(sentencesIn(text), [text])
  }
})
