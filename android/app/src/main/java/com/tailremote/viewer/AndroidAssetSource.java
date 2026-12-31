package com.tailremote.viewer;

import android.content.res.AssetManager;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;

/** Reads the web/ snapshot packaged into the APK assets. */
final class AndroidAssetSource implements AssetSource {
    private final AssetManager assets;

    AndroidAssetSource(AssetManager assets) {
        this.assets = assets;
    }

    @Override
    public byte[] read(String name) {
        if (name == null || name.isEmpty() || name.startsWith("/")
                || name.contains("..") || name.indexOf('\\') >= 0) {
            return null;
        }
        try (InputStream in = assets.open(name)) {
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] buffer = new byte[16384];
            int read;
            while ((read = in.read(buffer)) > 0) {
                out.write(buffer, 0, read);
            }
            return out.toByteArray();
        } catch (IOException ex) {
            return null;
        }
    }
}
