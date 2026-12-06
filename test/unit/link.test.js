'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { parseTime, parseRange, allowedUrl, parseLinkCommand } = require('../../src/media/link');

test('parseTime reads seconds, m:ss and h:mm:ss', () => {
    assert.equal(parseTime('12'), 12);
    assert.equal(parseTime('1:05'), 65);
    assert.equal(parseTime('1:02:03'), 3723);
    assert.equal(parseTime('abc'), null);
    assert.equal(parseTime('1:2:3:4'), null);
});

test('parseRange returns undefined when missing and null when malformed', () => {
    assert.equal(parseRange(undefined), undefined);
    assert.deepEqual(parseRange('0:12-0:17'), { start: 12, end: 17 });
    assert.equal(parseRange('5-2'), null);
    assert.equal(parseRange('5'), null);
    assert.equal(parseRange('a-b'), null);
});

test('allowedUrl accepts only YouTube and TikTok hosts over http(s)', () => {
    assert.ok(allowedUrl('https://youtu.be/abc'));
    assert.ok(allowedUrl('https://www.youtube.com/watch?v=abc'));
    assert.ok(allowedUrl('https://vm.tiktok.com/xyz/'));
    assert.equal(allowedUrl('https://youtube.com.evil.com/x'), null);
    assert.equal(allowedUrl('https://evil.com/youtube.com'), null);
    assert.equal(allowedUrl('ftp://youtube.com/x'), null);
    assert.equal(allowedUrl('https://user:pw@youtube.com/x'), null);
    assert.equal(allowedUrl('not a url'), null);
});

test('parseLinkCommand recognises the command with a link', () => {
    assert.equal(parseLinkCommand('!ses', '!ses'), null);
    assert.equal(parseLinkCommand('hello https://youtu.be/a', '!ses'), null);
    assert.deepEqual(parseLinkCommand('!SES https://youtu.be/a 1-3', '!ses'),
        { url: 'https://youtu.be/a', range: { start: 1, end: 3 }, valid: true });
    assert.equal(parseLinkCommand('!ses https://evil.com/a', '!ses').valid, false);
    assert.equal(parseLinkCommand('!ses https://youtu.be/a --exec=calc', '!ses').range, null);
});
