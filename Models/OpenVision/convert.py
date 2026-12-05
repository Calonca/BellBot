"""Rebuild the on-device vision models that replace Apple's Vision detectors (read by Sources/Concierge/OpenVision.swift).

    pip install onnx onnx2torch torch coremltools onnxruntime
    python convert.py

  YuNet.mlpackage           face_detection_yunet_2023mar.onnx (OpenCV Zoo, MIT), 1×3×640×640 BGR 0–255
  DocAlignerLCNet.mlpackage lcnet100_h_e_bifpn_256_fp32.onnx (DocsaidLab DocAligner 1.1.1, Apache-2.0), 1×3×256×256 RGB 0–1
  YOLOXTiny.mlpackage       yolox_tiny.onnx (Megvii YOLOX 0.1.1rc0, Apache-2.0), 1×3×416×416 BGR 0–255

Shapes are fixed because traced reshapes bake the trace shape; the Swift side letterboxes or squashes.
DocAligner's BiFPN fusion is an Einsum ('i,i...->...') that Core ML cannot convert: it becomes Reshape·Mul·ReduceSum.
"""
import urllib.request, onnx, torch, numpy as np, coremltools as ct, onnxruntime as ort
from onnx import helper, numpy_helper
from onnx2torch import convert

SOURCES = {
    'yunet.onnx': 'https://github.com/opencv/opencv_zoo/raw/main/models/face_detection_yunet/face_detection_yunet_2023mar.onnx',
    'docaligner.onnx': 'https://github.com/DocsaidLab/DocAligner/releases/download/1.1.1/lcnet100_h_e_bifpn_256_fp32.onnx',
    'yolox_tiny.onnx': 'https://github.com/Megvii-BaseDetection/YOLOX/releases/download/0.1.1rc0/yolox_tiny.onnx',
}

def prepare(src, dst):
    m = onnx.load(src); g = m.graph; keep = []
    for n in g.node:  # Constant nodes → initializers (onnx2torch expects weights there)
        if n.op_type == 'Constant' and n.attribute[0].name == 'value':
            t = onnx.TensorProto(); t.CopyFrom(n.attribute[0].t); t.name = n.output[0]; g.initializer.append(t)
        else: keep.append(n)
    del g.node[:]; g.node.extend(keep)
    inits = {i.name: i for i in g.initializer}
    g.initializer.extend([numpy_helper.from_array(np.array([-1, 1, 1, 1, 1], np.int64), 'einsum_w_shape'),
                          numpy_helper.from_array(np.array([0], np.int64), 'einsum_axes')])
    nodes = []
    for n in g.node:
        a = {x.name: x for x in n.attribute}
        if 'auto_pad' in a and a['auto_pad'].s in (b'SAME_UPPER', b'SAME_LOWER'):
            k = list(inits[n.input[1]].dims[2:]) if n.op_type == 'Conv' else list(a['kernel_shape'].ints)
            s = list(a['strides'].ints) if 'strides' in a else [1] * len(k)
            d = list(a['dilations'].ints) if 'dilations' in a else [1] * len(k)
            tot = [max((ki - 1) * di + 1 - si, 0) for ki, si, di in zip(k, s, d)]
            beg = [t // 2 for t in tot]
            n.attribute.remove(a['auto_pad']); n.attribute.append(helper.make_attribute('pads', beg + [t - b for t, b in zip(tot, beg)]))
        if n.op_type == 'Einsum':
            w, x = n.input; o = n.output[0]
            nodes += [helper.make_node('Reshape', [w, 'einsum_w_shape'], [o + '_w']),
                      helper.make_node('Mul', [o + '_w', x], [o + '_m']),
                      helper.make_node('ReduceSum', [o + '_m', 'einsum_axes'], [o], keepdims=0)]
        else: nodes.append(n)
    del g.node[:]; g.node.extend(nodes); onnx.save(m, dst)

def to_coreml(src, dst, shape, name, outputs, scale, description):
    prepare(src, 'prepared_' + src)
    model = convert(onnx.load('prepared_' + src)).eval(); example = torch.rand(*shape) * scale
    ml = ct.convert(torch.jit.trace(model, example), inputs=[ct.TensorType(name=name, shape=shape)],
                    outputs=[ct.TensorType(name=o) for o in outputs], minimum_deployment_target=ct.target.iOS17,
                    compute_precision=ct.precision.FLOAT16)
    ml.short_description = description; ml.save(dst)
    ref = ort.InferenceSession(src).run(None, {name: example.numpy()}); got = ml.predict({name: example.numpy()})
    print(dst, [float(np.abs(r - got[o]).max()) for r, o in zip(ref, outputs)])

for file, url in SOURCES.items(): urllib.request.urlretrieve(url, file)
to_coreml('yunet.onnx', 'YuNet.mlpackage', (1, 3, 640, 640), 'input',
          [f'{k}_{s}' for k in ('cls', 'obj', 'bbox', 'kps') for s in (8, 16, 32)], 255, 'YuNet face detector 2023mar (OpenCV Zoo, MIT)')
to_coreml('docaligner.onnx', 'DocAlignerLCNet.mlpackage', (1, 3, 256, 256), 'img', ['heatmap'], 1,
          'DocAligner lcnet100 heatmap (DocsaidLab, Apache-2.0)')
to_coreml('yolox_tiny.onnx', 'YOLOXTiny.mlpackage', (1, 3, 416, 416), 'images', ['output'], 255,
          'YOLOX-Tiny COCO detector (Megvii, Apache-2.0)')
