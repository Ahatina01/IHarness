package studio.sandbox;

import java.io.File;
import java.io.IOException;
import java.nio.file.AccessDeniedException;
import java.nio.file.Files;
import java.security.AccessController;
import java.security.PrivilegedActionException;
import java.security.PrivilegedExceptionAction;

public final class GradleTemporaryFiles {
    private GradleTemporaryFiles() {}

    public static File createTempFile(String prefix, String suffix, File directory) throws IOException {
        return Files.createTempFile(directory.toPath(), prefix, suffix).toFile();
    }

    // ZipFS invokes this during its map cleanup after closing the channel. AppContainer
    // may deny the canonical path query even when compiler reads of the archive succeed.
    // There is no registry entry for a ZipFS opened directly by path.
    @SuppressWarnings("removal")
    public static Object doPrivileged(PrivilegedExceptionAction<?> action) throws PrivilegedActionException {
        try {
            return AccessController.doPrivileged(action);
        } catch (PrivilegedActionException error) {
            if (error.getException() instanceof AccessDeniedException) return null;
            throw error;
        }
    }
}
