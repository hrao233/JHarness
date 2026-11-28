package local.jharness.agent;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.ByteBuffer;
import java.nio.CharBuffer;
import java.nio.charset.CharsetDecoder;
import java.nio.charset.CodingErrorAction;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardOpenOption;
import java.util.function.Consumer;

record CommandOutput(String text, boolean truncated, boolean logComplete) {
    private static final int HALF = 6000;
    private static final int STREAM_CHAR_BUDGET = 16_000;

    static CommandOutput capture(InputStream input, Path log) throws IOException {
        return capture(input, log, null);
    }

    static CommandOutput capture(InputStream input, Path log, Consumer<String> onDelta) throws IOException {
        var head = new ByteArrayOutputStream(HALF);
        byte[] tail = new byte[HALF];
        int cursor = 0;
        long tailBytes = 0;
        OutputStream archive = null;
        if (log != null) {
            try {
                Files.createDirectories(log.getParent());
                archive = Files.newOutputStream(log, StandardOpenOption.CREATE_NEW);
            } catch (IOException ignored) {
                // Continue draining the child even if the workspace cannot store a log.
            }
        }
        CharsetDecoder streamDecoder = onDelta == null
                ? null
                : StandardCharsets.UTF_8.newDecoder()
                        .onMalformedInput(CodingErrorAction.REPLACE)
                        .onUnmappableCharacter(CodingErrorAction.REPLACE);
        ByteBuffer streamIn = onDelta == null ? null : ByteBuffer.allocate(4096 + 4);
        CharBuffer streamOut = onDelta == null ? null : CharBuffer.allocate(4096 + 4);
        int streamedChars = 0;
        boolean complete = false;
        try (input) {
            byte[] buffer = new byte[4096];
            int n;
            while ((n = input.read(buffer)) != -1) {
                if (archive != null) {
                    try {
                        archive.write(buffer, 0, n);
                    } catch (IOException e) {
                        try { archive.close(); } catch (IOException ignored) { }
                        archive = null;
                    }
                }
                if (streamDecoder != null && streamedChars < STREAM_CHAR_BUDGET && n > 0) {
                    streamIn.put(buffer, 0, n);
                    streamIn.flip();
                    streamOut.clear();
                    streamDecoder.decode(streamIn, streamOut, false);
                    streamIn.compact();
                    streamOut.flip();
                    if (streamOut.hasRemaining()) {
                        int allow = Math.min(streamOut.remaining(), STREAM_CHAR_BUDGET - streamedChars);
                        String chunk = streamOut.subSequence(0, allow).toString();
                        streamedChars += chunk.length();
                        emitQuietly(onDelta, chunk);
                    }
                }
                int prefix = Math.min(n, HALF - head.size());
                head.write(buffer, 0, prefix);
                int count = n - prefix;
                int first = Math.min(count, HALF - cursor);
                System.arraycopy(buffer, prefix, tail, cursor, first);
                System.arraycopy(buffer, prefix + first, tail, 0, count - first);
                cursor = (cursor + count) % HALF;
                tailBytes += count;
            }
            if (streamDecoder != null && streamedChars < STREAM_CHAR_BUDGET && streamIn.position() > 0) {
                streamIn.flip();
                streamOut.clear();
                streamDecoder.decode(streamIn, streamOut, true);
                streamDecoder.flush(streamOut);
                streamOut.flip();
                if (streamOut.hasRemaining()) {
                    int allow = Math.min(streamOut.remaining(), STREAM_CHAR_BUDGET - streamedChars);
                    emitQuietly(onDelta, streamOut.subSequence(0, allow).toString());
                }
            }
            complete = archive != null;
        } finally {
            if (archive != null) {
                try { archive.close(); } catch (IOException e) { complete = false; }
            }
        }
        boolean truncated = tailBytes > HALF;
        byte[] headBytes = head.toByteArray();
        if (!truncated) {
            var full = new ByteArrayOutputStream(headBytes.length + (int) tailBytes);
            full.writeBytes(headBytes);
            full.write(tail, 0, (int) tailBytes);
            return new CommandOutput(full.toString(StandardCharsets.UTF_8), false, complete);
        }
        byte[] orderedTail = new byte[HALF];
        int firstPart = HALF - cursor;
        System.arraycopy(tail, cursor, orderedTail, 0, firstPart);
        System.arraycopy(tail, 0, orderedTail, firstPart, cursor);
        String headText = decodeHeadBoundarySafe(headBytes);
        String tailText = decodeTailBoundarySafe(orderedTail);
        return new CommandOutput(
                headText + "\n[输出已截断，保留首尾]\n" + tailText,
                true,
                complete);
    }

    private static void emitQuietly(Consumer<String> onDelta, String chunk) {
        if (chunk.isEmpty()) return;
        try {
            onDelta.accept(chunk);
        } catch (RuntimeException ignored) {
            // Live UI streaming is best-effort and must never abort command capture.
        }
    }

    /** Trim any trailing incomplete multi-byte UTF-8 sequence caused by slicing at HALF bytes. */
    static String decodeHeadBoundarySafe(byte[] bytes) {
        int end = bytes.length;
        int scanLimit = Math.max(0, end - 3);
        for (int i = end - 1; i >= scanLimit; i--) {
            int b = bytes[i] & 0xFF;
            if ((b & 0x80) == 0) {
                break; // Complete ASCII byte at end or after complete sequence
            }
            if ((b & 0xC0) != 0x80) {
                // Found a UTF-8 lead byte (or invalid byte >= 0xF8)
                int expectedLen = (b & 0xE0) == 0xC0 ? 2
                        : (b & 0xF0) == 0xE0 ? 3
                        : (b & 0xF8) == 0xF0 ? 4 : 1;
                if (expectedLen > 1 && end - i < expectedLen) {
                    end = i;
                }
                break;
            }
        }
        return new String(bytes, 0, end, StandardCharsets.UTF_8);
    }

    /** Skip any leading orphan UTF-8 continuation bytes caused by slicing at the tail boundary. */
    static String decodeTailBoundarySafe(byte[] bytes) {
        int start = 0;
        int limit = Math.min(bytes.length, 3);
        while (start < limit && (bytes[start] & 0xC0) == 0x80) {
            start++;
        }
        return new String(bytes, start, bytes.length - start, StandardCharsets.UTF_8);
    }
}
