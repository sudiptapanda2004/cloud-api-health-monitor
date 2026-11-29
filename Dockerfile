# Use a lightweight official Python image to keep container size small
FROM python:3.12-slim

# Set working directory inside the container
WORKDIR /app

# Copy requirements first so Docker caches installed packages between rebuilds
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

# Copy application source code and HTML templates
COPY app/ ./app/
COPY templates/ ./templates/
COPY static/ ./static/

# Document that the FastAPI server listens on port 8000
EXPOSE 8000

# Bind to 0.0.0.0 so requests from outside the container can reach FastAPI
CMD ["uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8000"]