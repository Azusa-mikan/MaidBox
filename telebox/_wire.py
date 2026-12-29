import asyncio
import json
import math
import struct
from collections import OrderedDict

FRAME_LIMIT = 1 << 20
BUSINESS_LIMIT = 4 << 20
CONTROL_LIMIT = 64 << 10
HEADER = struct.Struct("!I")


class WireError(Exception):
    pass


class FrameTooLarge(WireError):
    pass


def encode(message):
    try:
        body = json.dumps(message, ensure_ascii=False, allow_nan=False, separators=(",", ":")).encode(
            "utf-8", errors="backslashreplace")
    except (ValueError, TypeError, RecursionError) as error:
        raise WireError("frame is not JSON encodable") from error
    if not 1 <= len(body) <= FRAME_LIMIT:
        raise FrameTooLarge("frame exceeds 1 MiB")
    return HEADER.pack(len(body)) + body


def _invalid_constant(value):
    raise ValueError(f"invalid JSON constant {value}")


def _finite_float(value):
    number = float(value)
    if not math.isfinite(number):
        raise ValueError("JSON number is out of range")
    return number


def _object(pairs):
    obj = dict(pairs)
    if len(obj) != len(pairs):
        raise ValueError("duplicate JSON key")
    return obj


class Wire:
    def __init__(self, sock):
        self.socket = sock
        self.socket.setblocking(False)
        self.loop = asyncio.get_running_loop()
        self.failure = self.loop.create_future()
        self._queues = (OrderedDict(), OrderedDict())
        self._sizes = [0, 0]
        self._wake = asyncio.Event()
        self._finishing = False

    async def _read_exact(self, size, *, eof=False):
        data = bytearray(size)
        view = memoryview(data)
        received = 0
        while received < size:
            count = await self.loop.sock_recv_into(self.socket, view[received:])
            if not count:
                if eof and received == 0:
                    return None
                raise WireError("truncated frame")
            received += count
        return data

    async def receive(self):
        header = await self._read_exact(HEADER.size, eof=True)
        if header is None:
            return None
        size, = HEADER.unpack(header)
        if not 1 <= size <= FRAME_LIMIT:
            raise WireError("invalid frame length")
        body = await self._read_exact(size)
        try:
            message = json.loads(body.decode("utf-8"), parse_constant=_invalid_constant, parse_float=_finite_float,
                                 object_pairs_hook=_object)
        except (ValueError, RecursionError) as error:
            raise WireError("invalid UTF-8 or JSON frame") from error
        if not isinstance(message, dict):
            raise WireError("expected a JSON object")
        return message

    async def write_handshake(self, frame):
        await self.loop.sock_sendall(self.socket, frame)

    def enqueue(self, message, *, control=False, large_result=False):
        frame = encode(message)
        # Manifests can exceed the entire control lane; they must not crowd out pong/cancel.
        control = control and not (large_result and len(frame) > CONTROL_LIMIT)
        index = int(control)
        budget = CONTROL_LIMIT if control else BUSINESS_LIMIT
        if self._sizes[index] + len(frame) > budget:
            if control:
                raise WireError("control write budget exhausted")
            return None
        ticket = index, object()
        self._queues[index][ticket] = frame
        self._sizes[index] += len(frame)
        self._wake.set()
        return ticket

    def discard(self, ticket):
        index, _ = ticket
        frame = self._queues[index].pop(ticket, None)
        if frame is not None:
            self._sizes[index] -= len(frame)
        return frame is not None

    def finish(self):
        self._finishing = True
        self._wake.set()

    async def write(self):
        while True:
            for index in (1, 0):
                queue = self._queues[index]
                if queue:
                    _, frame = queue.popitem(last=False)
                    try:
                        await self.loop.sock_sendall(self.socket, frame)
                    finally:
                        self._sizes[index] -= len(frame)
                    break
            else:
                if self._finishing:
                    return
                self._wake.clear()
                await self._wake.wait()

    def abort(self, error):
        if not self.failure.done():
            self.failure.set_result(error)
