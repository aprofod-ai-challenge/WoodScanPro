"""
Package di gestione cataste: CRUD, pipeline di processing in background,
stream SSE, confirm con calcolo volume.

Il resto del backend (main.py) si aspetta `cataste.router`, quindi lo
ri-esportiamo qui.
"""
from .router import router

__all__ = ["router"]
