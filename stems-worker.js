const runtimeUrl = 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.22.0/dist/ort.wasm.min.mjs';
const demucsUrl = 'https://cdn.jsdelivr.net/npm/demucs-web@1.0.2/src/index.js';
const modelUrl = 'https://huggingface.co/timcsy/demucs-web-onnx/resolve/92e33df61cfc9eb820272aaa62d2ef6dcf4d950d/htdemucs_embedded.onnx';
const worker = globalThis;
worker.onmessage = async ({ data: { left, right } }) => {
    let session;
    let stage = 'download';
    try {
        const [ort, { DemucsProcessor }, model] = await Promise.all([
            import(runtimeUrl),
            import(demucsUrl),
            fetch(modelUrl).then(response => {
                if (!response.ok)
                    throw new Error('Model download failed with HTTP ' + response.status);
                return response.arrayBuffer();
            }),
        ]);
        ort.env.wasm.numThreads = 1;
        stage = 'separate';
        worker.postMessage({ status: 'Loading the separation model…' });
        const processor = new DemucsProcessor({
            ort,
            sessionOptions: { executionProviders: ['wasm'] },
            onProgress: ({ progress }) => worker.postMessage({ status: 'Separating vocals and backing… ' + Math.min(100, Math.round(progress * 100)) + '%' }),
        });
        session = await processor.loadModel(model);
        const { vocals } = await processor.separate(left, right);
        worker.postMessage({ vocals }, [vocals.left.buffer, vocals.right.buffer]);
    }
    catch (error) {
        console.error('Stem separation failed:', error);
        worker.postMessage({ error: stage === 'download'
                ? 'Could not download the separation model. Check your connection and try again.'
                : 'Could not separate this clip. Try a shorter clip or close other browser tabs.' });
    }
    finally {
        await session?.release();
    }
};
export {};
