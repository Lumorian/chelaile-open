package org.chelaileopen.app.core;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.IOException;
import java.security.MessageDigest;

public final class UpdateTest {
    private static void reject(JSONObject data) throws Exception {
        try {
            Models.Release.newerThan(data, "0.3.9");
            throw new AssertionError("Unexpected release: " + data);
        } catch (IllegalArgumentException expected) {
        }
    }

    private static void rejectDownload(Models.Release release, long size, byte[] digest) throws Exception {
        try {
            Api.verifyDownload(release, size, digest);
            throw new AssertionError("Accepted damaged download");
        } catch (IOException expected) {
        }
    }

    public static void main(String[] args) throws Exception {
        String url = "https://github.com/Lumorian/chelaile-open/releases/download/v0.3.10/chelaile-open-0.3.10.apk";
        JSONObject asset = new JSONObject().put("name", "chelaile-open-0.3.10.apk")
                .put("state", "uploaded").put("size", 3).put("browser_download_url", url)
                .put("digest", "sha256:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
        JSONObject data = new JSONObject().put("draft", false).put("prerelease", false)
                .put("tag_name", "v0.3.10").put("assets", new JSONArray().put(asset));
        Models.Release release = Models.Release.newerThan(data, "0.3.9");
        if (release == null || !"0.3.10".equals(release.version)) throw new AssertionError();
        for (String local : new String[]{"0.3.10", "0.3.11", "0.4.0", "1.0.0"}) {
            if (Models.Release.newerThan(data, local) != null) throw new AssertionError(local);
        }
        byte[] digest = MessageDigest.getInstance("SHA-256").digest("abc".getBytes("UTF-8"));
        Api.verifyDownload(release, 3, digest);
        rejectDownload(release, 2, digest);
        digest[0] ^= 1;
        rejectDownload(release, 3, digest);

        reject(data.put("draft", true));
        reject(data.put("draft", false).put("prerelease", true));
        reject(data.put("prerelease", false).put("tag_name", "v0.3.10-beta"));
        data.put("tag_name", "v0.3.10");
        asset.put("browser_download_url", "https://example.com/other.apk");
        reject(data);
        asset.put("browser_download_url", url).remove("digest");
        reject(data);
        reject(data.put("assets", new JSONArray()));
        System.out.println("Update tests passed");
    }
}
