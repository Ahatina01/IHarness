package studio.sandbox;

import java.io.ByteArrayOutputStream;
import java.io.DataOutputStream;
import java.io.IOException;
import java.lang.instrument.ClassFileTransformer;
import java.lang.instrument.IllegalClassFormatException;
import java.lang.instrument.Instrumentation;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.nio.file.Path;
import java.security.ProtectionDomain;
import java.util.jar.JarFile;

public final class GradleCompatibility implements ClassFileTransformer {
    public static void premain(String options, Instrumentation instrumentation) throws Exception {
        var jar = Path.of(GradleCompatibility.class.getProtectionDomain().getCodeSource().getLocation().toURI());
        instrumentation.appendToBootstrapClassLoaderSearch(new JarFile(jar.toFile()));
        instrumentation.addTransformer(new GradleCompatibility());
    }

    @Override
    public byte[] transform(ClassLoader loader, String name, Class<?> type, ProtectionDomain domain, byte[] bytes)
            throws IllegalClassFormatException {
        try {
            if ("org/gradle/api/internal/file/temp/TempFiles".equals(name)) {
                return replaceCall(bytes, "java/io/File", "createTempFile",
                        "(Ljava/lang/String;Ljava/lang/String;Ljava/io/File;)Ljava/io/File;");
            }
            if ("jdk/nio/zipfs/ZipFileSystemProvider".equals(name)) {
                return replaceCall(bytes, "java/security/AccessController", "doPrivileged",
                        "(Ljava/security/PrivilegedExceptionAction;)Ljava/lang/Object;");
            }
            return null;
        } catch (IOException | RuntimeException error) {
            var failure = new IllegalClassFormatException("Unsupported Studio Java compatibility target");
            failure.initCause(error);
            throw failure;
        }
    }

    private static byte[] replaceCall(byte[] original, String ownerName, String method, String signature) throws IOException {
        var cursor = ByteBuffer.wrap(original);
        cursor.position(8);
        var count = Short.toUnsignedInt(cursor.getShort());
        if (count > 65533) return null;
        var offsets = new int[count];
        var tags = new int[count];
        var strings = new String[count];
        for (int index = 1; index < count; index++) {
            var tag = Byte.toUnsignedInt(cursor.get());
            tags[index] = tag;
            offsets[index] = cursor.position();
            int length;
            switch (tag) {
                case 1 -> {
                    length = Short.toUnsignedInt(cursor.getShort());
                    strings[index] = new String(original, cursor.position(), length, StandardCharsets.UTF_8);
                }
                case 3, 4, 9, 10, 11, 12, 17, 18 -> length = 4;
                case 5, 6 -> {
                    length = 8;
                    index++;
                }
                case 7, 8, 16, 19, 20 -> length = 2;
                case 15 -> length = 3;
                default -> { return null; }
            }
            cursor.position(cursor.position() + length);
        }
        int end = cursor.position();
        for (int index = 1; index < count; index++) {
            if (tags[index] != 10) continue;
            int reference = offsets[index];
            int owner = Short.toUnsignedInt(cursor.getShort(reference));
            if (!ownerName.equals(strings[Short.toUnsignedInt(cursor.getShort(offsets[owner]))])) continue;
            int description = offsets[Short.toUnsignedInt(cursor.getShort(reference + 2))];
            if (!method.equals(strings[Short.toUnsignedInt(cursor.getShort(description))]) ||
                    !signature.equals(strings[Short.toUnsignedInt(cursor.getShort(description + 2))])) continue;

            var changed = original.clone();
            ByteBuffer.wrap(changed).putShort(8, (short) (count + 2))
                    .putShort(reference, (short) (count + 1));
            var result = new ByteArrayOutputStream();
            var output = new DataOutputStream(result);
            output.write(changed, 0, end);
            output.writeByte(1);
            output.writeUTF("studio/sandbox/GradleTemporaryFiles");
            output.writeByte(7);
            output.writeShort(count);
            output.write(changed, end, changed.length - end);
            return result.toByteArray();
        }
        return null;
    }
}
