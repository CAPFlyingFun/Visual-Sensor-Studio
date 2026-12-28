import test from 'node:test';
import assert from 'node:assert/strict';
import {
  listCameras, newCameras, runningCameraId
} from '../.test-build/v2/camera/camera-list.js';

const cam = (deviceId, label) => ({ deviceId, label, groupId: '' });

test('every named camera gets a short, distinct name', () => {
  assert.deepEqual(listCameras([
    cam('a', 'Back Dual Wide Camera'),
    cam('b', 'Back Ultra Wide Camera'),
    cam('c', 'Front Camera'),
    cam('d', 'USB Camera (0bda:5830)')
  ]).map((c) => c.name), ['Back Dual Wide', 'Back Ultra Wide', 'Front', 'USB']);
});

test('two identical cameras are numbered, because equal buttons cannot be told apart', () => {
  assert.deepEqual(listCameras([cam('a', 'HD Webcam'), cam('b', 'HD Webcam'), cam('c', 'Thermal')])
    .map((c) => c.name), ['HD Webcam 1', 'HD Webcam 2', 'Thermal']);
});

test('a label that is only the word camera keeps it rather than going blank', () => {
  assert.equal(listCameras([cam('a', 'Camera')])[0].name, 'Camera');
});

test('unlabelled devices are not offered: before permission they cannot be named or opened', () => {
  assert.deepEqual(listCameras([cam('', ''), cam('x', '')]), []);
});

test('the running camera is read from the track, never assumed from the choice', () => {
  const devices = [cam('a', 'Back'), cam('b', 'Front'), cam('c', 'Twin'), cam('d', 'Twin')];
  assert.equal(runningCameraId(devices, 'b', 'Back'), 'b', 'the track id answers first');
  assert.equal(runningCameraId(devices, undefined, 'Front'), 'b', 'then an unambiguous label');
  assert.equal(runningCameraId(devices, undefined, 'Twin'), null, 'two of the same name is not an answer');
  assert.equal(runningCameraId(devices, 'gone', ''), null);
});

test('arrivals are announced only against a list that had something in it', () => {
  const a = { id: 'a', name: 'Back' };
  const t = { id: 't', name: 'Thermal' };
  assert.deepEqual(newCameras([], [a, t]), [], 'the first read is not news');
  assert.deepEqual(newCameras([a], [a, t]), [t]);
  assert.deepEqual(newCameras([a, t], [a]), [], 'leaving is not arriving');
});
