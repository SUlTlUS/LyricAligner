'use strict';

const createRunner = async (ort, modelBytes) => {
	const session = await ort.InferenceSession.create(modelBytes, { executionProviders: ['wasm'] });
	const input = session.inputNames?.[0] || 'mel';
	const output = session.outputNames?.[0] || 'output';
	return async (mel, dims) => {
		const tensor = new ort.Tensor('float32', mel, dims);
		const outputs = await session.run({ [input]: tensor });
		const data = outputs?.[output]?.data;
		if (!data) throw new Error('ONNX 推理未返回输出数据');
		return data;
	};
};

module.exports = { createRunner };
