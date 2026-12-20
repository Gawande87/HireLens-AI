const test = require('node:test');
const assert = require('node:assert/strict');

const {
    createInitialState,
    deriveFrameEvents
} = require('../utils/integrityEvents');

const T0 = 1_000_000;

test('face_absent is rule-based', () => {
    const state = createInitialState();

    deriveFrameEvents(
        state,
        { faceCount: 0 },
        T0
    );

    const [e] = deriveFrameEvents(
        state,
        { faceCount: 0 },
        T0 + 6000
    );

    assert.equal(e.event, 'face_absent');
    assert.equal(e.confidence, null);
    assert.equal(e.basis, 'rule');
    assert.equal(e.durationMs, 6000);
});

test('looking_away is rule-based', () => {
    const state = createInitialState();

    deriveFrameEvents(
        state,
        { faceCount: 1, lookingAway: true },
        T0
    );

    const [e] = deriveFrameEvents(
        state,
        { faceCount: 1, lookingAway: true },
        T0 + 6500
    );

    assert.equal(e.event, 'looking_away');
    assert.equal(e.confidence, null);
    assert.equal(e.basis, 'rule');
    assert.equal(e.durationMs, 6500);
});

test('multiple_faces is rule-based', () => {
    const [e] = deriveFrameEvents(
        createInitialState(),
        { faceCount: 2 },
        T0
    );

    assert.equal(e.event, 'multiple_faces');
    assert.equal(e.confidence, null);
    assert.equal(e.basis, 'rule');
    assert.ok(!('durationMs' in e));
});

test('phone_detected keeps detector score', () => {
    const [withScore] = deriveFrameEvents(
        createInitialState(),
        {
            faceCount: 1,
            phoneDetected: true,
            confidence: 0.62
        },
        T0
    );

    assert.equal(withScore.confidence, 0.62);
    assert.equal(withScore.basis, 'detector');

    const [noScore] = deriveFrameEvents(
        createInitialState(),
        {
            faceCount: 1,
            phoneDetected: true
        },
        T0
    );

    assert.equal(noScore.confidence, null);
    assert.equal(noScore.basis, 'rule');

    const [overOne] = deriveFrameEvents(
        createInitialState(),
        {
            faceCount: 1,
            phoneDetected: true,
            confidence: 7
        },
        T0
    );

    assert.equal(overOne.confidence, 1);
});

test('debounce still applies', () => {
    const state = createInitialState();

    assert.equal(
        deriveFrameEvents(
            state,
            { faceCount: 2 },
            T0
        ).length,
        1
    );

    assert.equal(
        deriveFrameEvents(
            state,
            { faceCount: 2 },
            T0 + 5000
        ).length,
        0
    );

    assert.equal(
        deriveFrameEvents(
            state,
            { faceCount: 2 },
            T0 + 16000
        ).length,
        1
    );
});