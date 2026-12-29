class Moorse < Formula
  desc "Single-screen dashboard for self-hosted containers, services and machine vitals"
  homepage "https://github.com/traeok/moorse"
  version "__VERSION__"
  license "MIT"

  on_macos do
    on_arm do
      url "https://github.com/traeok/moorse/releases/download/v#{version}/moorse-v#{version}-darwin-arm64.tar.gz"
      sha256 "__ARM64_SHA256__"
    end

    on_intel do
      url "https://github.com/traeok/moorse/releases/download/v#{version}/moorse-v#{version}-darwin-x64.tar.gz"
      sha256 "__X64_SHA256__"
    end
  end

  def install
    bin.install "moorse"
  end

  def post_install
    (etc/"moorse").mkpath
    (var/"log/moorse").mkpath
  end

  service do
    run [opt_bin/"moorse"]
    keep_alive true
    working_dir etc/"moorse"
    environment_variables NODE_ENV: "production",
                          MOORSE_HOST: "127.0.0.1",
                          MOORSE_CONFIG: etc/"moorse/moorse.yaml"
    log_path var/"log/moorse/moorse.log"
    error_log_path var/"log/moorse/moorse.log"
  end

  def caveats
    <<~EOS
      Start moorse and keep it running from login:
        brew services start moorse

      Config goes in #{etc}/moorse/moorse.yaml and secrets in #{etc}/moorse/.env.
      For CPU temperature and GPU metrics on Apple Silicon:
        brew install macmon
    EOS
  end

  test do
    assert_match version.to_s, shell_output("#{bin}/moorse --version")
  end
end
