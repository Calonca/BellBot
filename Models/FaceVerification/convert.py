#!/usr/bin/env python3
"""Rebuild BellBotFace.mlmodel from the Open Model Zoo FP32 Release 2023.0, revision 1.

Use coremltools==8.3.0. Download face-reidentification-retail-0095.{xml,bin}
from https://storage.openvinotoolkit.org/repositories/open_model_zoo/2023.0/models_bin/1/face-reidentification-retail-0095/FP32/
and pass both paths to this script. No model downloads occur in the app.
"""

import argparse
import hashlib
from collections import defaultdict
from pathlib import Path
import sys
import xml.etree.ElementTree as ET

from coremltools.proto import FeatureTypes_pb2, Model_pb2, NeuralNetwork_pb2


def checked_bytes(path, digest):
    content = path.read_bytes()
    if hashlib.sha384(content).hexdigest() != digest:
        raise ValueError(f"Checksum mismatch for {path}")
    return content


def integers(value):
    return [int(item) for item in value.split(",")]


def configure_padding(op, attrs):
    assert attrs["auto_pad"] == "explicit"
    for start, end in zip(integers(attrs["pads_begin"]), integers(attrs["pads_end"])):
        border = op.valid.paddingAmounts.borderAmounts.add()
        border.startEdgeSize = start
        border.endEdgeSize = end


def convert(xml, weights):
    if sys.byteorder != "little":
        raise RuntimeError("Converter requires a little-endian host")
    root = ET.fromstring(xml)
    model = Model_pb2.Model(specificationVersion=4)
    meta = model.description.metadata
    meta.shortDescription = "Open Model Zoo face-reidentification-retail-0095, converted to Core ML by BellBot."
    meta.author = "Intel Corporation"
    meta.license = "Apache-2.0"
    meta.versionString = "2023.0-1"
    image = model.description.input.add(name="face").type.imageType
    image.width = image.height = 128
    image.colorSpace = FeatureTypes_pb2.ImageFeatureType.BGR
    features = model.description.output.add(name="embedding").type.multiArrayType
    features.dataType = FeatureTypes_pb2.ArrayFeatureType.FLOAT32
    features.shape.extend([256, 1, 1])

    edges = defaultdict(dict)
    for edge in root.findall("edges/edge"):
        edges[edge.get("to-layer")][int(edge.get("to-port"))] = edge.get("from-layer")
    layers = root.findall("layers/layer")
    result = next(layer for layer in layers if layer.get("type") == "Result")
    final_id = edges[result.get("id")][0]
    blobs, constants = {}, {}

    for layer in layers:
        index, kind = layer.get("id"), layer.get("type")
        attrs = layer.find("data").attrib if layer.find("data") is not None else {}
        if kind == "Parameter":
            blobs[index] = "face"
            continue
        if kind == "Result":
            continue
        if kind == "Const":
            assert attrs["element_type"] == "f32"
            start, size = int(attrs["offset"]), int(attrs["size"])
            constants[index] = (integers(attrs["shape"]), memoryview(weights)[start:start + size].cast("f"))
            continue

        parents = [parent for _, parent in sorted(edges[index].items())]
        inputs = [blobs[parent] for parent in parents if parent not in constants]
        parameters = [constants[parent] for parent in parents if parent in constants]
        name = f"layer_{index}"
        blobs[index] = "embedding" if index == final_id else name
        node = model.neuralNetwork.layers.add(name=name)
        node.input.extend(inputs)
        node.output.append(blobs[index])

        if kind in ("Convolution", "GroupConvolution"):
            shape, values = parameters[0]
            op = node.convolution
            groups = shape.pop(0) if kind == "GroupConvolution" else 1
            out_channels, kernel_channels, height, width = shape
            op.nGroups = groups
            op.outputChannels, op.kernelChannels = groups * out_channels, kernel_channels
            op.kernelSize.extend([height, width])
            op.stride.extend(integers(attrs["strides"]))
            op.dilationFactor.extend(integers(attrs["dilations"]))
            configure_padding(op, attrs)
            op.weights.floatValue.extend(values)
        elif kind in ("Add", "Multiply") and parameters:
            shape, values = parameters[0]
            assert shape == [1, len(values), 1, 1]
            if kind == "Add":
                node.bias.shape.append(len(values))
                node.bias.bias.floatValue.extend(values)
            else:
                node.scale.shapeScale.append(len(values))
                node.scale.scale.floatValue.extend(values)
        elif kind == "Add":
            node.add.SetInParent()
        elif kind == "Multiply":
            node.multiply.SetInParent()
        elif kind == "PReLU":
            _, values = parameters[0]
            assert len(values) == 1
            node.activation.leakyReLU.alpha = values[0]
        elif kind == "AvgPool":
            op = node.pooling
            op.type = NeuralNetwork_pb2.PoolingLayerParams.AVERAGE
            op.kernelSize.extend(integers(attrs["kernel"]))
            op.stride.extend(integers(attrs["strides"]))
            op.avgPoolExcludePadding = attrs["exclude-pad"] == "true"
            configure_padding(op, attrs)
        elif kind == "Sigmoid":
            node.activation.sigmoid.SetInParent()
        else:
            raise ValueError(f"Unsupported OpenVINO operation {kind}")
    return model.SerializeToString(deterministic=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("xml", type=Path)
    parser.add_argument("weights", type=Path)
    parser.add_argument("--output", type=Path, default=Path(__file__).with_name("BellBotFace.mlmodel"))
    args = parser.parse_args()
    xml = checked_bytes(args.xml, "d5adadadf98f45459bf740b0d5cb425b029ef81133280d3b4f9d0ba0d565b8e21b834c3d030448b8926d849340a8ca7a")
    weights = checked_bytes(args.weights, "953bb75f16d4e7faa0a19700871e6107726cb83e0e062215a841848335694a1e274c61efacab81b4d240d935fe30efda")
    output = convert(xml, weights)
    args.output.write_bytes(output)
    print(f"{hashlib.sha256(output).hexdigest()}  {args.output}")
