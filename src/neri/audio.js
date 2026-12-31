'use strict';

const { SR, resampleTo16kMono } = require('./mel');

// Only consume buffers owned by this decode operation. A view can share its
// backing store with unrelated bytes, so isolate a partial range first.
const audioBuffer = (data, consume = false) => {
	const buffer = data.buffer || data;
	const offset = data.byteOffset || 0;
	if (consume && !offset && data.byteLength === buffer.byteLength) return buffer;
	return buffer.slice(offset, offset + data.byteLength);
};

const decodeUcBuffer = (data, consume = false) => {
	if (!data) return null;
	const bytes = new Uint8Array(audioBuffer(data, consume));
	for (let i = 0; i < bytes.length; i++) bytes[i] ^= 0xa3;
	return bytes.buffer;
};

// Decoded channels belong to this job. Reuse the first plane for the mix.
const mixChannels = (planes, sampleRate) => {
	const mono = planes[0];
	if (planes.length > 1) {
		for (let c = 1; c < planes.length; c++) {
			const channel = planes[c];
			for (let i = 0; i < mono.length; i++) mono[i] += channel[i];
		}
		const scale = 1 / planes.length;
		for (let i = 0; i < mono.length; i++) mono[i] *= scale;
	}
	return sampleRate === SR ? mono : resampleTo16kMono(mono, sampleRate, 1);
};

module.exports = { audioBuffer, decodeUcBuffer, mixChannels };
