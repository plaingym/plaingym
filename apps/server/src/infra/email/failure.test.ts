// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { emailRecipientRefusal, emailServiceFailure, smtpTestFailure } from './failure.js';
import { DeliveryError } from './index.js';
import { SmtpDeliveryError } from './smtp.js';

const refused = (cause: unknown) => new SmtpDeliveryError('not_accepted', 'SMTP failed', { cause });

describe('the sending service\'s failures', () => {
  it('names a refused login, a failed connection, a failed secure connection and a refused sender', () => {
    expect(emailServiceFailure(refused({ code: 'EAUTH', responseCode: 535, response: '535 5.7.8 Authentication failed' }))).toBe('authentication');
    expect(emailServiceFailure(refused({ code: 'ECONNECTION' }))).toBe('connection');
    expect(emailServiceFailure(refused({ code: 'ETLS' }))).toBe('tls');
    expect(emailServiceFailure(refused({ code: 'EENVELOPE', command: 'MAIL FROM', responseCode: 550 }))).toBe('sender_refused');
    // A host refused before connecting has no cause and is the service's connection.
    expect(emailServiceFailure(new SmtpDeliveryError('not_accepted', 'SMTP host refused'))).toBe('connection');
  });
  it('blames nothing for a refused recipient or body, an unknown outcome or another error', () => {
    expect(emailServiceFailure(refused({ code: 'EENVELOPE', command: 'RCPT TO', responseCode: 550 }))).toBeNull();
    expect(emailServiceFailure(refused({ code: 'EMESSAGE', command: 'DATA', responseCode: 552 }))).toBeNull();
    expect(emailServiceFailure(new SmtpDeliveryError('unknown', 'SMTP delivery outcome is unknown', { cause: { code: 'ECONNECTION' } }))).toBeNull();
    expect(emailServiceFailure(new Error('SMTP failed'))).toBeNull();
    expect(emailServiceFailure({ code: 'EAUTH' })).toBeNull();
    expect(emailServiceFailure(undefined)).toBeNull();
  });
  it('blames nothing for a delivery error the SMTP transport did not make', () => {
    expect(emailServiceFailure(new DeliveryError('not_accepted', 'Email delivery could not be reserved', { cause: { code: 'ECONNECTION' } }))).toBeNull();
    expect(emailServiceFailure(new DeliveryError('not_accepted', 'Another attempt is sending this email'))).toBeNull();
    expect(emailServiceFailure(new DeliveryError('not_accepted', 'Email message could not be composed'))).toBeNull();
  });
  it('reads the sender refusal from a nested cause, and survives a getter that throws', () => {
    expect(emailServiceFailure(refused({ cause: { code: 'EENVELOPE', command: 'MAIL FROM', responseCode: 553 } }))).toBe('sender_refused');
    const hostile = { code: 'EENVELOPE', get command(): string { throw new Error('getter'); } };
    expect(emailServiceFailure(refused(hostile))).toBeNull();
  });
  it('keeps the test-send classes, including a connect timeout on port 465 with STARTTLS', () => {
    const connectTimeout = refused({ code: 'ETIMEDOUT', command: 'CONN' });
    expect(emailServiceFailure(connectTimeout, { port: 465, security: 'starttls' })).toBe('tls');
    expect(emailServiceFailure(connectTimeout, { port: 587, security: 'starttls' })).toBe('connection');
    // A timeout with no command, such as the host lookup's own, is a plain connection failure.
    expect(emailServiceFailure(refused({ code: 'ETIMEDOUT' }), { port: 465, security: 'starttls' })).toBe('connection');
    expect(smtpTestFailure({ code: 'EENVELOPE', responseCode: 550, response: '550 5.7.1 Relaying denied' })).toBe('sender_refused');
    expect(smtpTestFailure({ code: 'EENVELOPE', command: 'RCPT TO', responseCode: 550, response: '550 5.7.1 Relaying denied' })).toBe('authentication');
    expect(emailServiceFailure(refused({ code: 'EENVELOPE', command: 'MAIL FROM', responseCode: 550, response: '550 5.7.1 Sender address rejected' }))).toBe('sender_refused');
  });
  it('does not count a recipient refused at RCPT TO as the gym\'s login failing', () => {
    expect(emailServiceFailure(refused({ code: 'EENVELOPE', command: 'RCPT TO', responseCode: 550, response: '550 5.7.1 Recipient address rejected' }))).toBeNull();
    expect(emailServiceFailure(refused({ code: 'EENVELOPE', command: 'RCPT TO', responseCode: 554, response: '554 5.7.1 Relay access denied' }))).toBeNull();
    expect(emailServiceFailure(refused({ code: 'EENVELOPE', command: 'RCPT TO', responseCode: 530 }))).toBe('authentication');
    expect(emailServiceFailure(refused({ code: 'EAUTH' }))).toBe('authentication');
  });
  it('blames nothing for Nodemailer\'s own message-size refusal, and catches a delayed sender refusal at RCPT TO', () => {
    expect(emailServiceFailure(refused({ code: 'EMESSAGE', command: 'MAIL FROM' }))).toBeNull();
    expect(emailServiceFailure(refused({ code: 'EENVELOPE', command: 'MAIL FROM', responseCode: 550 }))).toBe('sender_refused');
    expect(emailServiceFailure(refused({ code: 'EENVELOPE', command: 'RCPT TO', responseCode: 553,
      response: '553 5.7.1 <desk@gym.example>: Sender address rejected: not owned by user' }))).toBe('sender_refused');
    expect(emailServiceFailure(refused({ code: 'EENVELOPE', command: 'RCPT TO', responseCode: 550,
      response: '550 5.1.1 <member@gym.example>: Recipient address rejected' }))).toBeNull();
    expect(emailServiceFailure(refused({ code: 'EENVELOPE', command: 'RCPT TO', responseCode: 553,
      response: '553 5.1.3 <bad@>: Invalid address syntax' }))).toBeNull();
    expect(emailServiceFailure(refused({ code: 'EENVELOPE', command: 'RCPT TO', responseCode: 553 }))).toBeNull();
  });
});

describe('a recipient or message refusal', () => {
  it('is a refusal at RCPT TO or DATA that is not the sending service\'s failure', () => {
    expect(emailRecipientRefusal(refused({ code: 'EENVELOPE', command: 'RCPT TO', responseCode: 550 }))).toBe(true);
    expect(emailRecipientRefusal(refused({ code: 'EMESSAGE', command: 'DATA', responseCode: 552 }))).toBe(true);
  });
  it('is not a service failure, a sender refused at RCPT TO, an unknown outcome or another error', () => {
    expect(emailRecipientRefusal(refused({ code: 'EAUTH', responseCode: 535 }))).toBe(false);
    const senderRefused = refused({ code: 'EENVELOPE', command: 'RCPT TO', responseCode: 553,
      response: '553 5.7.1 <desk@gym.example>: Sender address rejected: not owned by user' });
    expect(emailServiceFailure(senderRefused)).toBe('sender_refused');
    expect(emailRecipientRefusal(senderRefused)).toBe(false);
    expect(emailRecipientRefusal(new SmtpDeliveryError('unknown', 'SMTP delivery outcome is unknown',
      { cause: { code: 'EENVELOPE', command: 'RCPT TO', responseCode: 550 } }))).toBe(false);
    expect(emailRecipientRefusal(new Error('SMTP failed'))).toBe(false);
    expect(emailRecipientRefusal(new DeliveryError('not_accepted', 'Another attempt is sending this email',
      { cause: { code: 'EENVELOPE', command: 'RCPT TO', responseCode: 550 } }))).toBe(false);
    expect(emailRecipientRefusal(refused({ code: 'EMESSAGE', command: 'MAIL FROM' }))).toBe(false);
  });
});

describe('a message refused at DATA', () => {
  const atData = (responseCode: number, status: string) => refused({ code: 'EMESSAGE', command: 'DATA', responseCode,
    response: `${responseCode} ${status} Message refused` });
  it('is the sending service\'s failure for a security or policy status, not a recipient refusal', () => {
    for (const [code, status] of [[554, '5.7.1'], [451, '4.7.1'], [550, '5.7.606']] as const) {
      expect(emailServiceFailure(atData(code, status))).toBe('sender_refused');
      expect(emailRecipientRefusal(atData(code, status))).toBe(false);
    }
  });
  it('is the message\'s refusal for any other status', () => {
    for (const [code, status] of [[550, '5.6.0'], [552, '5.3.4']] as const) {
      expect(emailServiceFailure(atData(code, status))).toBeNull();
      expect(emailRecipientRefusal(atData(code, status))).toBe(true);
    }
  });
});
