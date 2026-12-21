/** Feedback links, review, and what may appear on the home page (Section 4.7). */
import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import { prisma } from '../../lib/prisma.js';
import {
  createChristmasParty,
  createContact,
  daysFromNow,
  giveTicket,
  hoursFromNow,
} from '../../test/fixtures.js';
import { bearer, createStaffUser, makeApp, signIn, type TestApp } from '../../test/helpers.js';
import { feedbackLink } from './feedback.service.js';

let app: TestApp;
beforeEach(() => {
  app = makeApp();
});

const tokenOf = (link: string) => link.split('/feedback/')[1]!;

async function guestWhoCame() {
  const party = await createChristmasParty({
    startsAt: hoursFromNow(-18),
    endsAt: hoursFromNow(-12),
    status: 'PAST',
  });
  const ada = await createContact({ firstName: 'Ada', lastName: 'Obi' });
  const ticket = await giveTicket(ada, party.event, party.tiers.girls, {
    status: 'CHECKED_IN',
    checkedInAt: new Date(),
  });
  return { party, ada, ticket, token: tokenOf(feedbackLink(ticket)) };
}

const post = (token: string, body: object) =>
  request(app).post(`/api/v1/public/feedback/${token}`).send(body);
const adminToken = async () =>
  (await signIn(app, await createStaffUser({ role: 'ADMIN', totp: true }))).accessToken;

describe('the personal feedback link', () => {
  it('saves one answer per person per party and gives points once', async () => {
    const { ada, token } = await guestWhoCame();
    const form = await request(app).get(`/api/v1/public/feedback/${token}`);
    expect(form.body.form).toMatchObject({
      firstName: 'Ada',
      suggestedName: 'Ada O.',
      points: 20,
      mine: null,
    });
    const first = await post(token, { rating: 5, comment: 'Best night ever', allowPublic: true });
    expect(first.body).toEqual({ pointsEarned: 20 });
    const second = await post(token, { rating: 4, comment: 'Still great' });
    expect(second.body).toEqual({ pointsEarned: 0 });
    const rows = await prisma.testimonial.findMany();
    expect(rows).toHaveLength(1);
    // Permission is never assumed: leaving the box unticked takes it back.
    expect(rows[0]).toMatchObject({
      rating: 4,
      allowPublic: false,
      status: 'PENDING',
      displayName: 'Ada O.',
    });
    const account = await prisma.loyaltyAccount.findUniqueOrThrow({ where: { contactId: ada.id } });
    expect(account.pointsBalance).toBe(20);
  });

  it('a guessed, edited or borrowed link does not work', async () => {
    const { ticket, token } = await guestWhoCame();
    const { token: other } = await guestWhoCame();
    const flipped = token.slice(0, -1) + (token.endsWith('A') ? 'B' : 'A');
    for (const bad of [flipped, token.slice(0, 22) + other.slice(22), 'A'.repeat(46)]) {
      expect((await request(app).get(`/api/v1/public/feedback/${bad}`)).status).toBe(404);
      expect((await post(bad, { rating: 1 })).status).toBe(404);
    }
    expect((await request(app).get('/api/v1/public/feedback/short')).status).toBe(400);
    // The ticket was passed to someone else: the old link is dead.
    const friend = await createContact();
    await prisma.ticket.update({ where: { id: ticket.id }, data: { holderContactId: friend.id } });
    expect((await post(token, { rating: 1 })).status).toBe(404);
    expect(await prisma.testimonial.count()).toBe(0);
  });

  it('only for people who came, and only for a while', async () => {
    const { ticket, token, party } = await guestWhoCame();
    await prisma.ticket.update({ where: { id: ticket.id }, data: { status: 'VALID', checkedInAt: null } });
    expect((await post(token, { rating: 5 })).status).toBe(404);
    await prisma.ticket.update({
      where: { id: ticket.id },
      data: { status: 'CHECKED_IN', checkedInAt: new Date() },
    });
    await prisma.event.update({
      where: { id: party.event.id },
      data: { startsAt: daysFromNow(-62), endsAt: daysFromNow(-61) },
    });
    expect((await post(token, { rating: 5 })).status).toBe(409);
  });

  it('refuses odd ratings and fields it did not ask for', async () => {
    const { token } = await guestWhoCame();
    for (const body of [
      { rating: 0 },
      { rating: 6 },
      { rating: 4.5 },
      { rating: 5, status: 'APPROVED' },
      {},
    ]) {
      expect((await post(token, body)).status).toBe(400);
    }
  });
});

describe('testimonials on the home page', () => {
  const home = async () => (await request(app).get('/api/v1/public/testimonials')).body.data;

  it('need the guest’s permission AND the host’s approval', async () => {
    const { token } = await guestWhoCame();
    await post(token, { rating: 5, comment: 'Best night ever', allowPublic: false });
    const admin = await adminToken();
    const { id } = await prisma.testimonial.findFirstOrThrow();
    const decide = (status: string) =>
      request(app)
        .post(`/api/v1/admin/testimonials/${id}`)
        .set(...bearer(admin))
        .send({ status });
    expect((await decide('APPROVED')).status).toBe(409);
    // Not even a direct database write can publish it without permission.
    await expect(
      prisma.testimonial.update({ where: { id }, data: { status: 'APPROVED' } }),
    ).rejects.toThrow();

    await post(token, { rating: 5, comment: 'Best night ever', allowPublic: true });
    expect(await home()).toEqual([]);
    expect((await decide('APPROVED')).status).toBe(204);
    expect(await home()).toEqual([
      expect.objectContaining({ rating: 5, comment: 'Best night ever', displayName: 'Ada O.' }),
    ]);

    // Changing the text after approval sends it back to review.
    await post(token, { rating: 5, comment: 'Buy followers at evil.example', allowPublic: true });
    expect(await home()).toEqual([]);
  });

  it('never show the guest’s number, full name or contact id', async () => {
    const { token, ada } = await guestWhoCame();
    await post(token, { rating: 5, comment: 'Yes!', allowPublic: true });
    await prisma.testimonial.updateMany({ data: { status: 'APPROVED', approvedAt: new Date() } });
    const text = JSON.stringify(await home());
    expect(text).toContain('Yes!');
    expect(text).not.toContain(ada.phone!.slice(4));
    expect(text).not.toContain('Obi');
    expect(text).not.toContain(ada.id);
  });

  it('are reviewed by Owner and Admin only', async () => {
    const door = (await signIn(app, await createStaffUser({ role: 'DOOR_STAFF' }))).accessToken;
    expect((await request(app).get('/api/v1/admin/testimonials')).status).toBe(401);
    const res = await request(app)
      .get('/api/v1/admin/testimonials')
      .set(...bearer(door));
    expect(res.status).toBe(403);
  });
});
