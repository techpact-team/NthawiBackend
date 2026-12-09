FROM postgres:16-bookworm
RUN apt-get update && apt-get install -y --no-install-recommends restic ca-certificates && rm -rf /var/lib/apt/lists/*
COPY backup.sh /usr/local/bin/nthawi-backup
RUN chmod 0755 /usr/local/bin/nthawi-backup
USER postgres
ENTRYPOINT ["bash","/usr/local/bin/nthawi-backup"]
