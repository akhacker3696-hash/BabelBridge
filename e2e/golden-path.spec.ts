/**
 * Golden path (docs/04 task 5.7, ADR-016).
 *
 * Two contexts, two languages, one message each way, the original toggle, and a reload.
 * The fake provider answers `[target] text`, so "translated" is unambiguous.
 *
 * The reload assertion is deliberate: the session lives in memory only (ADR-005, L-10), so a
 * reload returns to the join screen and rejoining must replay the room's history. Claiming a
 * persisted session here would be the easiest thing to get wrong.
 */

import { expect, test, type Browser, type Page } from '@playwright/test';

const ROOM_NAME = 'Golden path';

async function openJoinScreen(page: Page): Promise<void> {
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'SignBridge' })).toBeVisible();
}

async function createRoom(page: Page, name: string, language: string): Promise<string> {
  await openJoinScreen(page);
  await page.getByLabel('Your name').fill(name);
  await page.getByLabel('You read and write in').selectOption(language);
  await page.getByRole('button', { name: 'Create a room' }).click();
  await page.getByLabel('Room name').fill(ROOM_NAME);
  await page.getByRole('button', { name: 'Create and join' }).click();
  await expect(page.getByRole('heading', { name: ROOM_NAME })).toBeVisible();

  const code = page.locator('header').getByText(/^[A-Z0-9]{8}$/).first();
  await expect(code).toBeVisible();
  return (await code.innerText()).trim();
}

async function joinRoomWithCode(
  page: Page,
  name: string,
  language: string,
  code: string,
): Promise<void> {
  await openJoinScreen(page);
  await page.getByLabel('Your name').fill(name);
  await page.getByLabel('You read and write in').selectOption(language);
  await page.getByLabel('Room code').fill(code);
  await page.getByRole('button', { name: 'Join room' }).click();
  await expect(page.getByRole('heading', { name: ROOM_NAME })).toBeVisible();
}

async function send(page: Page, composerLabel: string, text: string): Promise<void> {
  // The composer is labelled in the interface language, which follows the reader (6.11).
  const composer = page.getByRole('textbox', { name: composerLabel });
  await composer.fill(text);
  await composer.press('Enter');
  await expect(composer).toHaveValue('');
}

/** Both contexts in one browser so they share nothing but the room code. */
async function twoPages(browser: Browser): Promise<{ alice: Page; bob: Page }> {
  // Pinned to English so the join screen and Alice's room stay stable in English; Bob's
  // interface still switches to Japanese once he joins, which is the point of 6.11.
  const aliceContext = await browser.newContext({ locale: 'en-US' });
  const bobContext = await browser.newContext({ locale: 'en-US' });
  return { alice: await aliceContext.newPage(), bob: await bobContext.newPage() };
}

test('two people read each other in their own language, and history survives a rejoin', async ({
  browser,
}) => {
  const { alice, bob } = await twoPages(browser);

  // Alice writes in English and opens the room.
  const code = await createRoom(alice, 'Mira', 'en');
  // Bob reads and writes Japanese, and joins with the code alone.
  await joinRoomWithCode(bob, 'Kenji', 'ja', code);
  await expect(bob.getByRole('heading', { name: ROOM_NAME })).toBeVisible();

  // One message each way, each rendered in the other reader's language.
  await send(alice, 'Message in English', 'Good morning');
  await expect(bob.getByText('[ja] Good morning')).toBeVisible();

  // Bob's whole interface is Japanese: the send button, not just the message text.
  await expect(bob.getByRole('button', { name: '送信' })).toBeVisible();
  await send(bob, '日本語でメッセージ', 'おはよう');
  // Anchored on the author, not the text: toggling the original changes the text the
  // bubble is found by, and a text filter would stop resolving mid-test.
  const bobBubble = alice.locator('li', { hasText: 'Kenji' });
  const body = bobBubble.locator('div[dir="auto"]');
  await expect(body).toHaveText('[en] おはよう');
  await expect(bobBubble.getByText('Translated from Japanese')).toBeVisible();

  // The sender's exact words are one click away, and the toggle is reversible.
  await bobBubble.getByRole('button', { name: 'Original' }).click();
  await expect(body).toHaveText('おはよう');
  await bobBubble.getByRole('button', { name: 'Hide original' }).click();
  await expect(body).toHaveText('[en] おはよう');

  // A reload ends the in-memory session; rejoining replays the history.
  await alice.reload();
  await expect(alice.getByLabel('Your name')).toBeVisible();
  await alice.getByLabel('Your name').fill('Mira');
  await alice.getByLabel('Room code').fill(code);
  await alice.getByRole('button', { name: 'Join room' }).click();
  await expect(alice.getByRole('heading', { name: ROOM_NAME })).toBeVisible();
  await expect(alice.getByText('[en] おはよう')).toBeVisible();
  await expect(alice.getByText('Good morning')).toBeVisible();
});
