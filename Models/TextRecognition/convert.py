"""Rebuild the on-device OCR models from PaddleOCR PP-OCRv5 (Apache-2.0).

    pip install onnx onnx2torch torch coremltools onnxruntime
    python convert.py

Detector: PaddlePaddle/PP-OCRv5_mobile_det_onnx (inference.onnx), fixed 1×3×1024×1024, BGR, ImageNet mean/std.
Recognizers: latin_PP-OCRv5_mobile_rec (accented names) and en_PP-OCRv5_mobile_rec (digits, MRZ); both from (monkt/paddleocr-onnx languages/english/rec.onnx), fixed 1×3×48×1280, (x/127.5 − 1).
Shapes are fixed because traced reshapes bake the trace shape; the Swift reader letterboxes and pads.
"""
import urllib.request, onnx, torch, numpy as np, coremltools as ct, onnxruntime as ort
from onnx import helper
from onnx2torch import convert

SOURCES = {
    'det.onnx': 'https://huggingface.co/PaddlePaddle/PP-OCRv5_mobile_det_onnx/resolve/main/inference.onnx',
    'rec.onnx': 'https://huggingface.co/monkt/paddleocr-onnx/resolve/main/languages/english/rec.onnx',
    'latin_rec.onnx': 'https://huggingface.co/monkt/paddleocr-onnx/resolve/main/languages/latin/rec.onnx',
}

def fold_constants_and_pads(path):
    m = onnx.load(path); g = m.graph; keep = []
    for n in g.node:
        if n.op_type == 'Constant' and n.attribute[0].name == 'value':
            t = onnx.TensorProto(); t.CopyFrom(n.attribute[0].t); t.name = n.output[0]; g.initializer.append(t)
        else: keep.append(n)
    del g.node[:]; g.node.extend(keep)
    inits = {i.name: i for i in g.initializer}
    for n in g.node:
        a = {x.name: x for x in n.attribute}
        if 'auto_pad' in a and a['auto_pad'].s in (b'SAME_UPPER', b'SAME_LOWER'):
            k = list(inits[n.input[1]].dims[2:]) if n.op_type == 'Conv' else list(a['kernel_shape'].ints)
            s = list(a['strides'].ints) if 'strides' in a else [1] * len(k)
            d = list(a['dilations'].ints) if 'dilations' in a else [1] * len(k)
            tot = [max((ki - 1) * di + 1 - si, 0) for ki, si, di in zip(k, s, d)]
            beg = [t // 2 for t in tot]; end = [t - b for t, b in zip(tot, beg)]
            n.attribute.remove(a['auto_pad']); n.attribute.append(helper.make_attribute('pads', beg + end))
    onnx.save(m, path)

def to_coreml(src, dst, shape):
    fold_constants_and_pads(src)
    model = convert(onnx.load(src)).eval(); example = torch.rand(*shape)
    ml = ct.convert(torch.jit.trace(model, example), inputs=[ct.TensorType(name='x', shape=shape)],
                    outputs=[ct.TensorType(name='y')], minimum_deployment_target=ct.target.iOS17,
                    compute_precision=ct.precision.FLOAT16)
    ml.short_description = 'PaddleOCR PP-OCRv5 (Apache-2.0), converted from ONNX'
    ml.save(dst)
    ref = ort.InferenceSession(src).run(None, {'x': example.numpy()})[0]
    print(dst, 'max |coreml − onnx|', np.abs(ref - ml.predict({'x': example.numpy()})['y']).max())

for name, url in SOURCES.items(): urllib.request.urlretrieve(url, name)
to_coreml('det.onnx', 'PPOCRv5Det.mlpackage', (1, 3, 1024, 1024))
to_coreml('rec.onnx', 'PPOCRv5Rec.mlpackage', (1, 3, 48, 1280))
to_coreml('latin_rec.onnx', 'PPOCRv5LatinRec.mlpackage', (1, 3, 48, 1280))
