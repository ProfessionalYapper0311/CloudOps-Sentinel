from pathlib import Path


# List of the Folders

folders = [
    "src/cloudops_sentinel",  # Corrected: match uv_build package directory in pyproject.toml
    "documents",
    "templates",
    "static",
    "uploads",
    "data",
]


# List of the Files

files = [
    # Root files
    "app.py",
    "data_ingestion.py",
    "requirements.txt",
    "Dockerfile",
    ".env",

    # Source files (corrected: placed inside src/cloudops_sentinel/ to match uv_build package)
    "src/cloudops_sentinel/__init__.py",
    "src/cloudops_sentinel/config.py",
    "src/cloudops_sentinel/db.py",
    "src/cloudops_sentinel/ingestion.py",
    "src/cloudops_sentinel/models.py",
    "src/cloudops_sentinel/self_rag.py",
    "src/cloudops_sentinel/vectorstore.py",

    # Frontend
    "templates/index.html",
    "static/styles.css",
    "static/app.js",
]


def create_project_structure():
    # Create folders
    for folder in folders:
        Path(folder).mkdir(parents=True, exist_ok=True)

    # Create files
    for file in files:
        file_path = Path(file)
        file_path.parent.mkdir(parents=True, exist_ok=True)  # Corrected: ensure parent dirs exist before touch()
        file_path.touch(exist_ok=True)


    print("Project structure created successfully!")


if __name__ == "__main__":
    create_project_structure()