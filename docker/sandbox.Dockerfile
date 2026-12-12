FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1

WORKDIR /sandbox
COPY sandbox_runner.py /sandbox/sandbox_runner.py

RUN chmod 555 /sandbox/sandbox_runner.py

USER 65534:65534

ENTRYPOINT ["python", "-I", "/sandbox/sandbox_runner.py"]
